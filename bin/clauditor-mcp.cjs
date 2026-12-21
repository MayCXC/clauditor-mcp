#!/usr/bin/env node
// Runs the clauditor-mcp binary from the platform package installed beside this
// one. Biome's launcher, adapted to clauditor-mcp's platform packages:
// https://github.com/biomejs/biome/blob/7d55c429c0a7232f8b68d5779ff92c00305ccd54/packages/%40biomejs/biome/bin/biome
const { platform, arch } = process;
const { execSync, spawnSync } = require("child_process");
const os = require("os");

function isMusl() {
  let stderr;
  try {
    stderr = execSync("ldd --version", {
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    stderr = err.stderr;
  }
  if (stderr && stderr.indexOf("musl") > -1) {
    return true;
  }
  return false;
}

const PLATFORMS = {
  win32: {
    x64: "clauditor-mcp-windows-x64/clauditor-mcp.exe",
    arm64: "clauditor-mcp-windows-arm64/clauditor-mcp.exe",
  },
  darwin: {
    x64: "clauditor-mcp-darwin-x64/clauditor-mcp",
    arm64: "clauditor-mcp-darwin-arm64/clauditor-mcp",
  },
  linux: {
    x64: "clauditor-mcp-linux-x64/clauditor-mcp",
    arm64: "clauditor-mcp-linux-arm64/clauditor-mcp",
  },
  "linux-musl": {
    x64: "clauditor-mcp-linux-x64-musl/clauditor-mcp",
    arm64: "clauditor-mcp-linux-arm64-musl/clauditor-mcp",
  },
};

const binPath =
  platform === "linux" && isMusl()
    ? PLATFORMS?.["linux-musl"]?.[arch]
    : PLATFORMS?.[platform]?.[arch];

if (binPath) {
  const result = spawnSync(require.resolve(binPath), process.argv.slice(2), {
    shell: false,
    stdio: "inherit",
  });

  if (result.error) {
    throw result.error;
  }

  // Signals leave status null, so map to the POSIX shell convention 128 + signal number.
  if (result.signal) {
    const signalNumber = os.constants.signals[result.signal];
    process.exitCode = signalNumber ? 128 + signalNumber : 1;
  } else {
    process.exitCode = result.status;
  }
} else {
  console.error(
    "clauditor-mcp does not ship a prebuilt binary for this platform. " +
      "Run it with Bun from https://github.com/MayCXC/clauditor-mcp.",
  );
  process.exitCode = 1;
}
