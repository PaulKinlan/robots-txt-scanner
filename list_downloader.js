import fetch from "node-fetch";
import fs from "node:fs";
import stream from "node:stream";
import { promisify } from "node:util";
import path from "node:path";
import AdmZip from "adm-zip";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const pipeline = promisify(stream.pipeline);

export const LIST_URL =
  "https://s3-us-west-1.amazonaws.com/umbrella-static/top-1m.csv.zip";
const CSV_FILENAME_IN_ZIP = "top-1m.csv";

export async function extractCsvFromZip(
  zipPath,
  outputDir = __dirname,
  { csvFilename = CSV_FILENAME_IN_ZIP } = {}
) {
  const zip = new AdmZip(zipPath);
  const zipEntries = zip.getEntries();

  const csvEntry = zipEntries.find(
    (entry) =>
      !entry.isDirectory && path.posix.basename(entry.entryName) === csvFilename
  );

  if (!csvEntry) {
    throw new Error(
      `Could not find ${csvFilename} inside the downloaded zip file.`
    );
  }

  const outputPath = path.join(outputDir, csvFilename);
  const content = zip.readFile(csvEntry);
  if (!content) {
    throw new Error(`Failed to read ${csvFilename} from zip archive.`);
  }
  await fs.promises.writeFile(outputPath, content);
  return outputPath;
}

export async function downloadList({
  url = LIST_URL,
  outputDir = __dirname,
  csvFilename = CSV_FILENAME_IN_ZIP,
  fetchImpl = fetch,
} = {}) {
  const zipOutputPath = path.join(outputDir, `${csvFilename}.zip`);
  console.log(`Attempting to download list from ${url}...`);

  try {
    const response = await fetchImpl(url);
    if (!response.ok) {
      throw new Error(
        `Failed to download list: ${response.status} ${response.statusText}`
      );
    }
    if (!response.body) {
      throw new Error("Response body is null");
    }

    await pipeline(response.body, fs.createWriteStream(zipOutputPath));
    const extractedPath = await extractCsvFromZip(zipOutputPath, outputDir, {
      csvFilename,
    });
    await fs.promises.unlink(zipOutputPath);
    return extractedPath;
  } catch (error) {
    try {
      if (fs.existsSync(zipOutputPath)) {
        await fs.promises.unlink(zipOutputPath);
      }
    } catch (cleanupError) {
      console.error("Error during cleanup:", cleanupError);
    }
    throw error;
  }
}
