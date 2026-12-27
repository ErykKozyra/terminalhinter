// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import * as esbuild from "esbuild";
import { execSync } from "node:child_process";
import crypto from "node:crypto";
import { createWriteStream } from "node:fs";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import type { ReadableStream } from "node:stream/web";

const require = createRequire(import.meta.url);

// Constants
const PKG_DIR = "pkg";
const BUNDLE_PATH = path.join(PKG_DIR, "index.cjs");
const SEA_CONFIG_PATH = path.join(PKG_DIR, "sea-config.json");
const SEA_BLOB_PATH = path.join(PKG_DIR, "sea-prep.blob");
const PLATFORM_ARCH = `${process.platform}-${process.arch}`;
const BINARY_NAME = process.platform === "win32" ? `terminalhinter-${PLATFORM_ARCH}.exe` : `terminalhinter-${PLATFORM_ARCH}`;
const BINARY_PATH = path.join(PKG_DIR, BINARY_NAME);
const NODE_VERSION = "22.24.0";
const ASSET_PATH_SEP = "____";

/** SHA-256 checksums for Node.js binaries from https://nodejs.org/dist/vX.X.X/SHASUMS256.txt */
const NODE_SHASUMS: Record<string, string> = {
  "node-v22.24.0-darwin-arm64.tar.gz": "3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b",
  "node-v22.24.0-darwin-x64.tar.gz": "c31d8e8e0312aa534472f9bbc08745cc00df11ec32038a29a52c34a486478741",
  "node-v22.24.0-linux-arm64.tar.gz": "c43161714546e5d65752727747aa2cec49248b03429bc26d406a8c1b097cee85",
  "node-v22.24.0-linux-x64.tar.gz": "041b90ba23e6cdf953295aa9eb437e4eba1e161eb492d52b63c1860ae428a463",
  "node-v22.24.0-win-arm64.zip": "05f458a6f16a9f035b1ee8e007416892b081fc3e3ce89f8f60feba99a8efae61",
  "node-v22.24.0-win-x64.zip": "4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366",
};

const getNodePtyPath = (): string => path.dirname(require.resolve("node-pty"));
const getAutocompletePath = (): string => path.dirname(require.resolve("@withfig/autocomplete"));

const getVersion = (): string => {
  const packageJson = JSON.parse(fs.readFileSync("package.json", "utf-8"));
  return packageJson.version;
};

// Bundle utilities
const readBundle = (): string => fs.readFileSync(BUNDLE_PATH, "utf-8");
const writeBundle = (content: string): void => fs.writeFileSync(BUNDLE_PATH, content, "utf-8");

const patchBundle = (search: string, replacement: string, description: string): void => {
  const content = readBundle();
  writeBundle(content.replace(search, replacement));
  console.log(`Patched: ${description}`);
};

const verifySha256 = async (filePath: string): Promise<void> => {
  const filename = path.basename(filePath);
  const expectedSha = NODE_SHASUMS[filename];
  if (!expectedSha) {
    throw new Error(`No SHA-256 checksum found for ${filename}`);
  }

  const fileBuffer = await fsPromises.readFile(filePath);
  const hash = crypto.createHash("sha256").update(fileBuffer).digest("hex");

  if (hash !== expectedSha) {
    throw new Error(`SHA-256 mismatch for ${filename}:\n  Expected: ${expectedSha}\n  Actual:   ${hash}`);
  }
  console.log(`SHA-256 verified: ${filename}`);
};

const downloadNodeBinary = async (): Promise<string> => {
  const isWindows = process.platform === "win32";
  const platform = isWindows ? "win" : process.platform;
  const ext = isWindows ? ".zip" : ".tar.gz";
  const archiveName = `node-v${NODE_VERSION}-${platform}-${process.arch}${ext}`;
  const archivePath = path.join(PKG_DIR, archiveName);
  const extractedDir = path.join(PKG_DIR, path.basename(archiveName, ext));
  const nodeBinary = isWindows ? path.join(extractedDir, "node.exe") : path.join(extractedDir, "bin", "node");

  const url = `https://nodejs.org/dist/v${NODE_VERSION}/${archiveName}`;
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new Error(`Failed to download Node.js from ${url}: ${response.statusText}`);
  }
  console.log(`Downloaded Node.js v${NODE_VERSION}`);

  fs.mkdirSync(PKG_DIR, { recursive: true });
  const writer = createWriteStream(archivePath);
  Readable.fromWeb(response.body as ReadableStream).pipe(writer);
  await finished(writer);

  await verifySha256(archivePath);

  if (process.platform === "win32") {
    // the tar Windows comes with (bsdtar) reads zip files; the runner images dropped unzip, and Git's own tar on PATH
    // reads no zip, hence the full path
    const tar = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
    execSync(`"${tar}" -xf "${archivePath}" -C "${PKG_DIR}"`, { stdio: "inherit" });
  } else {
    execSync(`tar -xzf "${archivePath}" -C "${PKG_DIR}"`, { stdio: "inherit" });
  }

  // Clean up archive
  fs.unlinkSync(archivePath);
  return nodeBinary;
};

const unsignBinary = (): void => {
  if (process.platform === "darwin") {
    execSync(`codesign --remove-signature "${BINARY_PATH}"`, { stdio: "inherit" });
  }
  console.log(`Removed code signature (if applicable)`);
};

const signBinary = (): void => {
  if (process.platform === "darwin") {
    execSync(`codesign --sign - --force "${BINARY_PATH}"`, { stdio: "inherit" });
  }
  console.log(`Signed binary (if applicable)`);
};

// Build steps
const buildBundle = async (): Promise<void> => {
  await esbuild.build({
    entryPoints: ["build/index.js"],
    bundle: true,
    outfile: BUNDLE_PATH,
    platform: "node",
    format: "cjs",
    sourcemap: true,
  });
  console.log(`Built bundle: ${BUNDLE_PATH}`);
};

const bundleNodePtyWorker = async (): Promise<string> => {
  const workerPath = path.join(getNodePtyPath(), "worker", "conoutSocketWorker.js");
  const result = await esbuild.build({
    entryPoints: [workerPath],
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
  });
  return result.outputFiles?.[0]?.text ?? "";
};

const applyBundlePatches = async (): Promise<void> => {
  // Patch native require
  patchBundle(
    'return { dir, module: require(dir + "/" + name + ".node") };',
    `var req = require("module").createRequire(__filename);
    return { dir, module: req(dir + "/" + name + ".node") };`,
    "native require",
  );

  // Patch native locations
  patchBundle(
    'var dirs = ["build/Release", "build/Debug", "prebuilds/" + process.platform + "-" + process.arch];',
    `var os_1 = require("os");
    var path_1 = require("path");
    var fs_1 = require("fs");
    var legacy_resources_dir = path_1.join(os_1.homedir(), ".terminalhinter");
    var xdg_data_home = process.platform !== "win32" ? (path_1.isAbsolute(process.env.XDG_DATA_HOME || "") ? process.env.XDG_DATA_HOME : path_1.join(os_1.homedir(), ".local", "share")) : void 0;
    var resources_dir = xdg_data_home && !fs_1.existsSync(legacy_resources_dir) ? path_1.join(xdg_data_home, "terminalhinter") : legacy_resources_dir;
    var dirs = [path_1.join(resources_dir, "native"), "build/Release", "build/Debug", "prebuilds/" + process.platform + "-" + process.arch];`,
    "native locations",
  );

  // Patch to handle absolute paths correctly (skip relative prefixes for absolute paths)
  patchBundle('var dir = r + "/" + d;', 'var dir = path_1.isAbsolute(d) ? d : r + "/" + d;', "absolute path handling");

  // Patch worker inline
  const workerCode = await bundleNodePtyWorker();
  patchBundle(
    'this._worker = new worker_threads_1.Worker(path_1.join(scriptPath, "worker/conoutSocketWorker.js"), { workerData });',
    `var script = \`${workerCode}\`
    this._worker = new worker_threads_1.Worker(script, { workerData, eval: true });`,
    "inline worker",
  );

  // Patch version
  patchBundle("__VERSION__", getVersion(), "version");
};

const copyNodePtyNatives = (): void => {
  const srcDir = path.join(getNodePtyPath(), "..", "prebuilds", PLATFORM_ARCH);
  if (!fs.existsSync(srcDir)) return;

  const destDir = path.join(PKG_DIR, "prebuilds", PLATFORM_ARCH);
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  fs.cpSync(srcDir, destDir, { recursive: true });
  console.log(`Copied natives: ${srcDir} -> ${destDir}`);
};

const copyAutocompleteSpecs = (): void => {
  const srcDir = path.join(getAutocompletePath());
  if (!fs.existsSync(srcDir)) return;

  const destDir = path.join(PKG_DIR, "specs");
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  fs.cpSync(srcDir, destDir, { recursive: true });
  console.log(`Copied specs: ${srcDir} -> ${destDir}`);
};

const generateSeaConfig = (): void => {
  const shellAssets = fs.readdirSync("shell");
  const prebuildsDir = path.join(PKG_DIR, "prebuilds", PLATFORM_ARCH);
  const specsDir = path.join(PKG_DIR, "specs");

  const nativeAssets = fs
    .readdirSync(prebuildsDir, { recursive: true })
    .map(String)
    .filter((file) => !file.endsWith(".pdb"))
    .filter((file) => fs.statSync(path.join(prebuildsDir, file)).isFile());

  const specAssets = fs
    .readdirSync(specsDir, { recursive: true })
    .map(String)
    .filter((file) => file.endsWith(".js"))
    .filter((file) => fs.statSync(path.join(specsDir, file)).isFile())
    // az is left out: it is a versioned spec and gives an empty list without `az --version` (see runtime.ts)
    .filter((file) => !["az"].some((name) => file.startsWith(name + path.sep)));

  const assets: Record<string, string> = {};
  shellAssets.forEach((file) => (assets[file] = `shell/${file}`));
  nativeAssets.forEach((file) => {
    assets[file.replaceAll(path.sep, ASSET_PATH_SEP)] = `pkg/prebuilds/${PLATFORM_ARCH}/${file}`.replaceAll(path.sep, "/");
  });
  specAssets.forEach((file) => {
    assets[file.replaceAll(path.sep, ASSET_PATH_SEP)] = `pkg/specs/${file}`.replaceAll(path.sep, "/");
  });

  const seaConfig = {
    main: BUNDLE_PATH,
    output: SEA_BLOB_PATH,
    execArgvExtension: "cli",
    disableExperimentalSEAWarning: true,
    // V8's compiled code in the binary: about 35 ms less for every new tab, since the bundle is not compiled again
    useCodeCache: true,
    assets,
  };

  fs.mkdirSync(PKG_DIR, { recursive: true });
  fs.writeFileSync(SEA_CONFIG_PATH, JSON.stringify(seaConfig, null, 2), "utf-8");
  console.log(`Generated SEA config: ${SEA_CONFIG_PATH}`);
};

const generateSeaBlob = (): void => {
  execSync(`${BINARY_PATH} --experimental-sea-config ${SEA_CONFIG_PATH}`, { stdio: "inherit" });
  console.log(`Generated SEA blob: ${SEA_BLOB_PATH}`);
};

const copyNodeExecutable = async (): Promise<void> => {
  const nodeBinary = await downloadNodeBinary();
  fs.copyFileSync(nodeBinary, BINARY_PATH);
  console.log(`Copied Node executable: ${BINARY_PATH}`);
};

const injectSeaBlob = async (): Promise<void> => {
  unsignBinary();

  const fuse = "--sentinel-fuse NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";
  const macho = process.platform === "darwin" ? "--macho-segment-name NODE_SEA" : "";
  execSync(`npx postject ${BINARY_PATH} NODE_SEA_BLOB ${SEA_BLOB_PATH} ${fuse} ${macho}`.trim(), { stdio: "inherit" });
  console.log(`Injected SEA blob: ${BINARY_PATH}`);

  signBinary();
};

const generatePackageJson = (): void => {
  const packageJson = {
    name: `@erykkozyra/terminalhinter-${PLATFORM_ARCH}`,
    version: getVersion(),
    description: "Platform binary for @erykkozyra/terminalhinter",
    license: "MIT",
    repository: {
      type: "git",
      url: "git+https://github.com/ErykKozyra/terminalhinter.git",
    },
    os: [process.platform],
    cpu: [process.arch],
    files: [BINARY_NAME],
    bin: {
      thint: BINARY_NAME,
      terminalhinter: BINARY_NAME,
    },
  };
  fs.writeFileSync(path.join(PKG_DIR, "package.json"), JSON.stringify(packageJson, null, 2), "utf-8");
};

const packageBinary = (): void => {
  execSync(`cd ${PKG_DIR} && npm pack`, { stdio: "inherit" });
};

const main = async (): Promise<void> => {
  await buildBundle();
  await applyBundlePatches();
  copyNodePtyNatives();
  copyAutocompleteSpecs();
  await copyNodeExecutable();
  generateSeaConfig();
  generateSeaBlob();
  await injectSeaBlob();
  generatePackageJson();
  packageBinary();
};

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
