const officialScheduleUrl =
  "https://raw.githubusercontent.com/nodejs/Release/main/schedule.json";
const fallbackEolUrl = "https://endoflife.date/api/nodejs.json";
const setupNodeManifestUrl =
  "https://raw.githubusercontent.com/actions/node-versions/main/versions-manifest.json";
const minimumNodeVersions = new Map([
  [22, "22.18.0"],
  [24, "24.11.0"],
]);

async function fetchText(url) {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch ${url}: ${response.status} ${response.statusText}`);
  }
  return response.text();
}

async function fetchJson(url) {
  const text = await fetchText(url);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Failed to parse JSON from ${url}: ${error.message}`);
  }
}

function parseIsoDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return null;
  }
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

async function readOfficialSchedule() {
  const schedule = await fetchJson(officialScheduleUrl);
  if (!schedule || typeof schedule !== "object" || Array.isArray(schedule)) {
    throw new Error("Official Node.js schedule JSON has an invalid top-level shape.");
  }

  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const releases = new Map();

  for (const [cycle, entry] of Object.entries(schedule)) {
    const majorMatch = /^v(\d+)$/.exec(cycle);
    if (!majorMatch || !entry || typeof entry !== "object") continue;

    const major = Number(majorMatch[1]);
    const end = parseIsoDate(entry.end);
    if (major < 22 || !end) continue;

    const started = parseIsoDate(entry.start);
    const alpha = parseIsoDate(entry.alpha);
    const hasStarted = (started && started <= today) || (alpha && alpha <= today);
    if (hasStarted && end >= today) {
      const lts = parseIsoDate(entry.lts);
      releases.set(major, {
        end,
        lts,
        source: officialScheduleUrl,
      });
    }
  }

  if (releases.size === 0) {
    throw new Error("Official Node.js schedule JSON returned no supported majors.");
  }
  return releases;
}

async function readFallbackEolSchedule() {
  const cycles = await fetchJson(fallbackEolUrl);
  if (!Array.isArray(cycles) || cycles.length === 0) {
    throw new Error("endoflife.date Node.js JSON has an invalid top-level shape.");
  }

  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const releases = new Map();

  for (const entry of cycles) {
    if (!entry || typeof entry.cycle !== "string") continue;
    const major = Number(entry.cycle);
    if (!Number.isInteger(major) || major < 22) continue;

    if (entry.eol === true) continue;
    const end = parseIsoDate(entry.eol);
    if (end && end >= today) {
      releases.set(major, {
        end,
        lts: parseIsoDate(entry.lts),
        source: fallbackEolUrl,
      });
    }
  }

  if (releases.size === 0) {
    throw new Error("endoflife.date returned no validated supported majors.");
  }
  return releases;
}

async function readSetupNodeStableMajors() {
  const versions = await fetchJson(setupNodeManifestUrl);
  if (!Array.isArray(versions) || versions.length === 0) {
    throw new Error("setup-node versions manifest has an unexpected shape.");
  }
  const majors = new Set(
    versions
      .map((entry) => entry?.version)
      .filter((version) => typeof version === "string" && /^\d+\./.test(version))
      .map((version) => Number(version.split(".")[0]))
      .filter((major) => Number.isInteger(major))
  );
  if (majors.size === 0) {
    throw new Error("setup-node versions manifest contained no valid versions.");
  }
  return majors;
}

async function main() {
  const fs = await import("node:fs");
  let releases;
  let releaseSource;
  try {
    releases = await readOfficialSchedule();
    releaseSource = officialScheduleUrl;
  } catch (officialError) {
    console.warn(`Official schedule unavailable or invalid: ${officialError.message}`);
    try {
      releases = await readFallbackEolSchedule();
      releaseSource = fallbackEolUrl;
    } catch (fallbackError) {
      throw new Error(
        `Both Node.js release sources failed; no changes were made. ` +
          `Fallback: ${fallbackError.message}`
      );
    }
  }
  console.log(`Using Node.js release source: ${releaseSource}`);
  const stableSetupNodeMajors = await readSetupNodeStableMajors();

  const supportedMajors = [...releases.keys()]
    .sort((a, b) => a - b);

  if (supportedMajors.length === 0) {
    throw new Error("The official Node.js release page returned no supported majors.");
  }

  const engineRange = supportedMajors
    .map((major) => {
      const minimum = minimumNodeVersions.get(major);
      if (minimum) return `^${minimum}`;
      return stableSetupNodeMajors.has(major)
        ? `^${major}.0.0`
        : `^${major}.0.0-0`;
    })
    .join(" || ");

  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const ltsMajors = supportedMajors.filter((major) => {
    const lts = releases.get(major)?.lts;
    return lts && lts <= today;
  });
  const defaultMajor =
    supportedMajors.includes(24) && ltsMajors.includes(24)
      ? 24
      : (ltsMajors.at(-1) || supportedMajors.at(-1));

  const packageJsonPath = "package.json";
  const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
  packageJson.engines = { node: engineRange };
  fs.writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`);

  const packageLockPath = "package-lock.json";
  const packageLock = JSON.parse(fs.readFileSync(packageLockPath, "utf8"));
  if (!packageLock.packages?.[""]) {
    throw new Error("package-lock.json has no root package metadata.");
  }
  packageLock.packages[""].engines = { node: engineRange };
  fs.writeFileSync(packageLockPath, `${JSON.stringify(packageLock, null, 2)}\n`);

  const ciPath = ".github/workflows/node.js.yml";
  let ci = fs.readFileSync(ciPath, "utf8");
  ci = ci.replace(
    /      matrix:\n[\s\S]*?(?=        # See supported Node\.js release schedule)/,
    (() => {
      const entries = supportedMajors
        .map((major) => {
          const minimum = minimumNodeVersions.get(major);
          const version = minimum
            ? `${minimum.split(".").slice(0, 2).join(".")}.x`
            : stableSetupNodeMajors.has(major)
              ? `${major}.x`
              : major;
          const line = `          - node-version: ${version}`;
          if (!stableSetupNodeMajors.has(major)) {
            return `${line}\n            experimental: true\n            allow_alpha: true`;
          }
          return `${line}\n            allow_alpha: false`;
        })
        .join("\n");
      return `      matrix:\n        include:\n${entries}\n`;
    })()
  );
  ci = ci.replace(
    /    strategy:\n(?:      fail-fast:\s*(?:true|false)\n)?/,
    "    strategy:\n      fail-fast: false\n"
  );
  ci = ci.replace(
    /        # Node\.js 27 is currently prerelease-only, so setup-node availability is experimental\.\n/,
    "        # Entries without a stable setup-node manifest release are experimental and cannot block merges.\n"
  );
  fs.writeFileSync(ciPath, ci);

  const devcontainerPath = ".devcontainer/devcontainer.json";
  let devcontainer = fs.readFileSync(devcontainerPath, "utf8");
  devcontainer = devcontainer.replace(
    /nvm (?:install|alias|use) (?:\d+)/g,
    (match) => match.replace(/\d+$/, String(defaultMajor))
  );
  fs.writeFileSync(devcontainerPath, devcontainer);

  for (const workflowPath of [
    ".github/workflows/npm-publish.yml",
    ".github/workflows/npm-publish-github-packages.yml",
    ".github/workflows/bump-version.yml",
  ]) {
    let workflow = fs.readFileSync(workflowPath, "utf8");
    workflow = workflow.replace(/node-version:\s*\d+(?:\.x)?/g, `node-version: ${defaultMajor}`);
    fs.writeFileSync(workflowPath, workflow);
  }

  const readmePath = "README.md";
  let readme = fs.readFileSync(readmePath, "utf8");
  readme = readme.replace(
    /Supports Node\.js [^.]+\./,
    `Supports Node.js ${supportedMajors
      .map((major) => {
        const minimum = minimumNodeVersions.get(major);
        return minimum ? `${minimum.split(".").slice(0, 2).join(".")}+` : major;
      })
      .join(", ")}.`
  );
  readme = readme.replace(
    /Node\.js \d+ is the default development and publishing runtime\./,
    `Node.js ${defaultMajor} is the default development and publishing runtime.`
  );
  fs.writeFileSync(readmePath, readme);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
