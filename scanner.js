import fs from "node:fs";
import readline from "node:readline";
import fetch from "node-fetch";
import PQueue from "p-queue";
import { initDb } from "./db_manager.js";

const CONCURRENCY = 10;
const REQUEST_TIMEOUT = 10000;
const USER_AGENT =
  "RobotsTxtAnalyzerBot/1.0 (+https://github.com/paulkinlan/robots-txt-scanner)";

export function normalizeBaseUrl(input) {
  if (typeof input !== "string") {
    throw new Error(`Invalid base URL: ${input}`);
  }
  const trimmed = input.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    throw new Error(`Invalid base URL: ${input}`);
  }

  const candidate = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : `https://${trimmed}`;

  try {
    const parsed = new URL(candidate);
    if (!parsed.hostname) {
      throw new Error("Missing hostname");
    }
    return parsed.origin;
  } catch {
    throw new Error(`Invalid base URL: ${input}`);
  }
}

export function parseDomainLine(line) {
  if (typeof line !== "string") {
    return null;
  }
  const trimmed = line.trim();
  if (!trimmed) {
    return null;
  }

  const parts = trimmed.split(",");
  const rankStr = parts[0]?.trim();
  const baseUrl = parts[1]?.trim();
  const rank = Number.parseInt(rankStr, 10);

  if (!baseUrl || !Number.isFinite(rank) || String(rank) !== rankStr) {
    return null;
  }

  return { rank, baseUrl };
}

export async function fetchRobotsTxt(
  baseUrl,
  { fetchImpl = fetch, timeoutMs = REQUEST_TIMEOUT, userAgent = USER_AGENT } = {}
) {
  const origin = normalizeBaseUrl(baseUrl);
  const robotsUrl = new URL("/robots.txt", origin).toString();

  try {
    const response = await fetchImpl(robotsUrl, {
      method: "GET",
      headers: { "User-Agent": userAgent },
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "follow",
      follow: 5,
    });

    if (response.ok) {
      const text = await response.text();
      return { url: robotsUrl, text };
    }
    if (response.status === 404) {
      return null;
    }

    throw new Error(
      `Fetch failed for ${robotsUrl} with status: ${response.status}`
    );
  } catch (error) {
    if (error.name === "AbortError" || error.name === "TimeoutError") {
      throw new Error(`Timeout fetching ${robotsUrl}`);
    }
    throw error;
  }
}

export function getBlockedAgents(robotsTxtContent, siteUrl = "") {
  if (typeof robotsTxtContent !== "string" || robotsTxtContent.length === 0) {
    return [];
  }

  const blockedAgents = new Set();
  const lines = robotsTxtContent.split(/\r?\n/);
  let currentUserAgents = [];
  let hasRules = false;
  let hasDisallow = false;

  const flushGroup = () => {
    if (currentUserAgents.length > 0 && hasDisallow) {
      for (const agent of currentUserAgents) {
        blockedAgents.add(agent);
      }
    }
    currentUserAgents = [];
    hasRules = false;
    hasDisallow = false;
  };

  for (const rawLine of lines) {
    // Strip inline comments while keeping blank-line detection on the original line
    const withoutComment = rawLine.replace(/#.*$/, "").trim();
    if (rawLine.trim() === "") {
      flushGroup();
      continue;
    }
    if (withoutComment === "") {
      // Comment-only line does not terminate an active user-agent group
      continue;
    }

    const uaMatch = withoutComment.match(/^User-agent:\s*(.+)$/i);
    if (uaMatch) {
      if (hasRules) {
        flushGroup();
      }
      const agent = uaMatch[1].trim();
      if (agent) {
        currentUserAgents.push(agent);
      }
      continue;
    }

    const disallowMatch = withoutComment.match(/^Disallow:\s*(.*)$/i);
    if (disallowMatch && currentUserAgents.length > 0) {
      hasRules = true;
      // Per RFC 9309, an empty Disallow value allows everything
      if (disallowMatch[1].trim().length > 0) {
        hasDisallow = true;
      }
      continue;
    }

    if (
      /^(Allow|Crawl-delay|Sitemap|Host):/i.test(withoutComment) &&
      currentUserAgents.length > 0
    ) {
      hasRules = true;
    }
  }

  flushGroup();

  if (blockedAgents.size > 0 && siteUrl) {
    console.log(
      `Found ${blockedAgents.size} potentially blocked agents for ${siteUrl}`
    );
  }
  return Array.from(blockedAgents);
}

export async function scanSites(
  listPath,
  dbManagerPassed,
  maxRank = null,
  {
    fetchImpl = fetch,
    concurrency = CONCURRENCY,
    timeoutMs = REQUEST_TIMEOUT,
  } = {}
) {
  console.log(`Starting scan process for list: ${listPath}`);
  if (maxRank !== null) {
    console.log(`Filtering: Only scanning sites with rank <= ${maxRank}`);
  }

  if (!fs.existsSync(listPath)) {
    throw new Error(`Domain list file not found at ${listPath}`);
  }

  const dbManager = dbManagerPassed || initDb();
  const queue = new PQueue({ concurrency });
  let isReadlinePaused = false;
  let processedCount = 0;
  let successCount = 0;
  let errorCount = 0;
  let lineCount = 0;

  const fileStream = fs.createReadStream(listPath);
  const rl = readline.createInterface({
    input: fileStream,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    lineCount++;
    const parsed = parseDomainLine(line);
    if (!parsed) {
      if (line.trim() !== "") {
        console.warn(`Skipping invalid line #${lineCount}: ${line}`);
      }
      return;
    }

    const { rank, baseUrl } = parsed;
    if (maxRank !== null && rank > maxRank) {
      return;
    }

    queue.add(async () => {
      try {
        const result = await fetchRobotsTxt(baseUrl, { fetchImpl, timeoutMs });
        if (result && result.text !== undefined) {
          const agents = getBlockedAgents(result.text, result.url);
          dbManager.addScanResult(result.url, agents, rank);
          successCount++;
        }
      } catch (error) {
        console.error(
          `Failed processing URL ${baseUrl} (Rank ${rank}): ${error.message}`
        );
        errorCount++;
      } finally {
        processedCount++;
        if (processedCount % 100 === 0) {
          console.log(
            `Progress: Processed ${processedCount} domains... (Success: ${successCount}, Errors: ${errorCount})`
          );
        }
      }
    });

    if (queue.size >= concurrency * 2) {
      rl.pause();
      isReadlinePaused = true;
    }
  });

  queue.addEventListener("next", () => {
    if (isReadlinePaused && queue.size < concurrency * 2) {
      rl.resume();
      isReadlinePaused = false;
    }
  });

  await new Promise((resolve, reject) => {
    rl.on("close", resolve);
    fileStream.on("error", reject);
  });

  await queue.onIdle();

  console.log("--- Scan Complete ---");
  console.log(`Total Domains Processed: ${processedCount}`);
  console.log(`Successful Fetches/Parses with robots.txt: ${successCount}`);
  console.log(`Errors Encountered: ${errorCount}`);
  console.log("---------------------");

  return { processedCount, successCount, errorCount, lineCount };
}
