#!/usr/bin/env node

import path from "node:path";
import { fileURLToPath } from "node:url";
import yargs from "yargs/yargs";
import { hideBin } from "yargs/helpers";
import { downloadList } from "./list_downloader.js";
import { scanSites } from "./scanner.js";
import { DEFAULT_DB_PATH, initDb, resetDb } from "./db_manager.js";

const scanBuilder = (yargsInstance) => {
  return yargsInstance
    .option("list", {
      alias: "l",
      type: "string",
      description: "Path to the CSV file containing domain names",
      demandOption: true,
    })
    .option("max-rank", {
      alias: "r",
      describe: "Only scan sites up to this rank (inclusive)",
      type: "number",
      nargs: 1,
    })
    .option("db", {
      type: "string",
      describe: "Path to the SQLite database file",
      default: DEFAULT_DB_PATH,
    });
};

export function createCli(
  argv = hideBin(process.argv),
  {
    downloadListImpl = downloadList,
    scanSitesImpl = scanSites,
    initDbImpl = initDb,
    resetDbImpl = resetDb,
  } = {}
) {
  return yargs(argv)
    .command(
      "download-list",
      "Download the Cisco Umbrella Top 1M list",
      () => {},
      async () => {
        console.log("Downloading list...");
        try {
          await downloadListImpl();
          console.log("List download finished successfully.");
        } catch (error) {
          console.error("Failed to download list:", error.message);
          process.exitCode = 1;
        }
      }
    )
    .command(
      "scan",
      "Scan robots.txt files from a list of domains",
      scanBuilder,
      async (parsed) => {
        const { list, maxRank, db } = parsed;
        const dbManager = initDbImpl(db);
        try {
          await scanSitesImpl(list, dbManager, maxRank ?? null);
        } catch (error) {
          console.error("Scan failed:", error.message);
          process.exitCode = 1;
        }
      }
    )
    .command(
      "query",
      "Query the database for blocked user agents",
      (yargsInstance) => {
        return yargsInstance
          .option("report", {
            alias: "r",
            type: "string",
            description:
              'Type of report to generate (e.g., "blocked-agents", "no-blocked-agents")',
            choices: ["blocked-agents", "no-blocked-agents"],
            demandOption: true,
          })
          .option("db", {
            type: "string",
            describe: "Path to the SQLite database file",
            default: DEFAULT_DB_PATH,
          });
      },
      async (parsed) => {
        console.log(`Querying report: ${parsed.report}...`);
        try {
          const dbManager = initDbImpl(parsed.db);
          if (!dbManager) {
            throw new Error("DB Manager failed to initialize.");
          }

          if (parsed.report === "blocked-agents") {
            const results = dbManager.queryBlockedAgentsReport();
            if (results && results.length > 0) {
              console.log("\n--- Blocked User Agents Report ---");
              console.log("Count | User Agent");
              console.log("------|------------");
              results.forEach((row) => {
                console.log(
                  `${String(row.block_count).padEnd(5)} | ${row.user_agent}`
                );
              });
              console.log("----------------------------------");
            } else {
              console.log("No blocked agents found in the database.");
            }
          } else if (parsed.report === "no-blocked-agents") {
            const result = dbManager.querySitesWithNoBlockedAgentsCount();
            console.log("\n--- Sites With No Blocked Agents Report ---");
            console.log(
              `Total sites found with zero blocked agents: ${result.count}`
            );
            console.log("-------------------------------------------");
          }
        } catch (error) {
          console.error("Query failed:", error.message);
          process.exitCode = 1;
        }
      }
    )
    .command(
      "reset-db",
      "Reset the database (Deletes all stored data!)",
      (yargsInstance) =>
        yargsInstance.option("db", {
          type: "string",
          describe: "Path to the SQLite database file",
          default: DEFAULT_DB_PATH,
        }),
      async (parsed) => {
        console.warn(
          "WARNING: Proceeding to reset the database. All data will be lost."
        );
        try {
          resetDbImpl(parsed.db);
        } catch (error) {
          console.error("Failed to reset database:", error.message);
          process.exitCode = 1;
        }
      }
    )
    .demandCommand(1, "You need at least one command before moving on")
    .help()
    .alias("help", "h")
    .strict();
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  console.log("Robots.txt Analyzer CLI");
  await createCli().parseAsync();
}
