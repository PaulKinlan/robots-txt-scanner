import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { execFileSync } from "node:child_process";
import AdmZip from "adm-zip";
import Database from "better-sqlite3";

import { createDbManager } from "../db_manager.js";
import {
  normalizeBaseUrl,
  parseDomainLine,
  fetchRobotsTxt,
  getBlockedAgents,
  scanSites,
} from "../scanner.js";
import { extractCsvFromZip, downloadList } from "../list_downloader.js";

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "robots-txt-scanner-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "robots-txt-scanner-"));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("normalizeBaseUrl handles bare domains, URLs with paths, and rejects invalid input", () => {
  assert.equal(normalizeBaseUrl("example.com"), "https://example.com");
  assert.equal(
    normalizeBaseUrl("  https://paul.kinlan.me/some/page?x=1  "),
    "https://paul.kinlan.me"
  );
  assert.equal(
    normalizeBaseUrl("http://sub.example.org:8080/foo"),
    "http://sub.example.org:8080"
  );
  assert.throws(() => normalizeBaseUrl(""), /Invalid base URL/);
  assert.throws(() => normalizeBaseUrl("not a url"), /Invalid base URL/);
  assert.throws(() => normalizeBaseUrl(null), /Invalid base URL/);
});

test("parseDomainLine parses valid CSV rows and rejects headers/invalid rows", () => {
  assert.deepEqual(parseDomainLine("1,google.com"), {
    rank: 1,
    baseUrl: "google.com",
  });
  assert.deepEqual(parseDomainLine("42, https://paul.kinlan.me/ "), {
    rank: 42,
    baseUrl: "https://paul.kinlan.me/",
  });
  assert.equal(parseDomainLine(""), null);
  assert.equal(parseDomainLine("rank,domain"), null);
  assert.equal(parseDomainLine("10abc,example.com"), null);
  assert.equal(parseDomainLine("1,"), null);
});

test("getBlockedAgents handles multi-agent groups, empty Disallow, comments, and CRLF", () => {
  const robotsTxt = [
    "# Global allow-all group",
    "User-agent: *",
    "Disallow:",
    "",
    "# AI crawlers share a block group",
    "User-agent: GPTBot",
    "# comment inside group should not split it",
    "User-agent: CCBot # inline comment",
    "Disallow: / # block root",
    "",
    "User-agent: AllowedBot",
    "Disallow: # empty after stripping comment",
    "Allow: /",
    "",
    "User-agent: Google-Extended",
    "Disallow: /private",
  ].join("\r\n");

  const blocked = getBlockedAgents(robotsTxt);
  assert.deepEqual(blocked.sort(), ["CCBot", "GPTBot", "Google-Extended"]);
});

test("getBlockedAgents returns empty array for empty or allow-only robots.txt", () => {
  assert.deepEqual(getBlockedAgents(""), []);
  assert.deepEqual(getBlockedAgents("User-agent: *\nAllow: /\nDisallow: \n"), []);
});

test("fetchRobotsTxt returns text on 200, null on 404, and throws on HTTP/timeout errors", async () => {
  const okResult = await fetchRobotsTxt("example.com/blog", {
    fetchImpl: async (url, init) => {
      assert.equal(url, "https://example.com/robots.txt");
      assert.equal(init.method, "GET");
      return { ok: true, status: 200, text: async () => "User-agent: *\nDisallow: /admin" };
    },
  });
  assert.deepEqual(okResult, {
    url: "https://example.com/robots.txt",
    text: "User-agent: *\nDisallow: /admin",
  });

  const notFound = await fetchRobotsTxt("https://missing.example", {
    fetchImpl: async () => ({ ok: false, status: 404 }),
  });
  assert.equal(notFound, null);

  await assert.rejects(
    () =>
      fetchRobotsTxt("https://err.example", {
        fetchImpl: async () => ({ ok: false, status: 503 }),
      }),
    /status: 503/
  );

  await assert.rejects(
    () =>
      fetchRobotsTxt("https://slow.example", {
        fetchImpl: async () => {
          const err = new Error("timed out");
          err.name = "TimeoutError";
          throw err;
        },
      }),
    /Timeout fetching https:\/\/slow\.example\/robots\.txt/
  );
});

test("db_manager stores, updates without duplicating, queries reports, migrates rank, and resets", () => {
  withTempDir((dir) => {
    // 1. Verify schema migration on a legacy sites table missing the rank column
    const legacyDbPath = path.join(dir, "legacy.db");
    const raw = new Database(legacyDbPath);
    raw.exec("CREATE TABLE sites (id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT UNIQUE NOT NULL);");
    raw.close();

    const migrated = createDbManager(legacyDbPath);
    try {
      const cols = migrated.db.pragma("table_info(sites)").map((c) => c.name);
      assert.ok(cols.includes("rank"), "rank column should be added by migration");
    } finally {
      migrated.close();
    }

    // 2. Verify CRUD, idempotent rescans, reports, and resetDb
    const manager = createDbManager(":memory:");
    try {
      manager.addScanResult("https://a.example/robots.txt", ["GPTBot", "CCBot"], 1);
      manager.addScanResult("https://b.example/robots.txt", ["GPTBot"], 2);
      manager.addScanResult("https://c.example/robots.txt", [], 3);

      // Rescanning site A replaces its blocked agents instead of duplicating them
      manager.addScanResult(
        "https://a.example/robots.txt",
        ["GPTBot", "ClaudeBot", "GPTBot", "x".repeat(600)],
        10
      );

      const report = manager.queryBlockedAgentsReport();
      assert.deepEqual(report, [
        { user_agent: "GPTBot", block_count: 2 },
        { user_agent: "ClaudeBot", block_count: 1 },
      ]);

      const noBlocked = manager.querySitesWithNoBlockedAgentsCount();
      assert.equal(noBlocked.count, 1);

      const siteARow = manager.db
        .prepare("SELECT rank FROM sites WHERE url = ?")
        .get("https://a.example/robots.txt");
      assert.equal(siteARow.rank, 10);

      manager.resetDb();
      assert.deepEqual(manager.queryBlockedAgentsReport(), []);
      assert.equal(manager.querySitesWithNoBlockedAgentsCount().count, 0);
    } finally {
      manager.close();
    }
  });
});

test("scanSites scans CSV domains with maxRank filtering and stores parsed results in SQLite", async () => {
  await withTempDirAsync(async (dir) => {
    const csvPath = path.join(dir, "domains.csv");
    fs.writeFileSync(
      csvPath,
      [
        "rank,domain",
        "1,alpha.example",
        "2,https://beta.example/path",
        "3,missing.example",
        "4,error.example",
        "5,skipped.example",
      ].join("\n")
    );

    const responses = new Map([
      [
        "https://alpha.example/robots.txt",
        {
          ok: true,
          status: 200,
          text: async () => "User-agent: GPTBot\nUser-agent: CCBot\nDisallow: /\n",
        },
      ],
      [
        "https://beta.example/robots.txt",
        {
          ok: true,
          status: 200,
          text: async () => "User-agent: *\nDisallow:\n",
        },
      ],
      ["https://missing.example/robots.txt", { ok: false, status: 404 }],
      ["https://error.example/robots.txt", { ok: false, status: 500 }],
    ]);

    const seenUrls = [];
    const manager = createDbManager(":memory:");
    try {
      const summary = await scanSites(csvPath, manager, 4, {
        concurrency: 2,
        fetchImpl: async (url) => {
          seenUrls.push(url);
          return responses.get(url);
        },
      });

      assert.equal(summary.processedCount, 4);
      assert.equal(summary.successCount, 2);
      assert.equal(summary.errorCount, 1);
      assert.ok(!seenUrls.includes("https://skipped.example/robots.txt"));

      assert.deepEqual(manager.queryBlockedAgentsReport(), [
        { user_agent: "CCBot", block_count: 1 },
        { user_agent: "GPTBot", block_count: 1 },
      ]);
      assert.equal(manager.querySitesWithNoBlockedAgentsCount().count, 1);
    } finally {
      manager.close();
    }

    await assert.rejects(
      () => scanSites(path.join(dir, "does-not-exist.csv"), null),
      /Domain list file not found/
    );
  });
});

test("list_downloader extracts top-1m.csv from zip and cleans up zip on success or failure", async () => {
  await withTempDirAsync(async (dir) => {
    const zip = new AdmZip();
    const csvContent = "1,example.com\n2,openai.com\n";
    zip.addFile("top-1m.csv", Buffer.from(csvContent, "utf8"));
    const zipBuf = zip.toBuffer();

    const extractedPath = await downloadList({
      url: "https://example.test/top-1m.csv.zip",
      outputDir: dir,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        statusText: "OK",
        body: Readable.from([zipBuf]),
      }),
    });

    assert.equal(extractedPath, path.join(dir, "top-1m.csv"));
    assert.equal(fs.readFileSync(extractedPath, "utf8"), csvContent);
    assert.equal(fs.existsSync(path.join(dir, "top-1m.csv.zip")), false);

    // Zip without top-1m.csv should throw and clean up zip
    const badZipPath = path.join(dir, "bad.zip");
    const badZip = new AdmZip();
    badZip.addFile("other.txt", Buffer.from("hello", "utf8"));
    badZip.writeZip(badZipPath);
    await assert.rejects(
      () => extractCsvFromZip(badZipPath, dir),
      /Could not find top-1m\.csv/
    );

    // Non-OK HTTP response throws cleanly
    await assert.rejects(
      () =>
        downloadList({
          url: "https://example.test/fail.zip",
          outputDir: dir,
          fetchImpl: async () => ({ ok: false, status: 502, statusText: "Bad Gateway" }),
        }),
      /502 Bad Gateway/
    );
  });
});

test("CLI --help, query, and reset-db work end-to-end against a temp SQLite database", () => {
  withTempDir((dir) => {
    const cliPath = path.resolve("index.js");
    const helpOutput = execFileSync(process.execPath, [cliPath, "--help"], {
      encoding: "utf8",
    });
    assert.match(helpOutput, /download-list/);
    assert.match(helpOutput, /scan/);
    assert.match(helpOutput, /query/);
    assert.match(helpOutput, /reset-db/);

    const dbPath = path.join(dir, "cli-test.db");
    const manager = createDbManager(dbPath);
    manager.addScanResult("https://site1.example/robots.txt", ["GPTBot"], 1);
    manager.addScanResult("https://site2.example/robots.txt", [], 2);
    manager.close();

    const blockedOut = execFileSync(
      process.execPath,
      [cliPath, "query", "--report", "blocked-agents", "--db", dbPath],
      { encoding: "utf8" }
    );
    assert.match(blockedOut, /1\s+\|\s+GPTBot/);

    const noBlockedOut = execFileSync(
      process.execPath,
      [cliPath, "query", "--report", "no-blocked-agents", "--db", dbPath],
      { encoding: "utf8" }
    );
    assert.match(noBlockedOut, /zero blocked agents: 1/);

    execFileSync(process.execPath, [cliPath, "reset-db", "--db", dbPath], {
      encoding: "utf8",
    });

    const afterReset = execFileSync(
      process.execPath,
      [cliPath, "query", "--report", "blocked-agents", "--db", dbPath],
      { encoding: "utf8" }
    );
    assert.match(afterReset, /No blocked agents found/);
  });
});
