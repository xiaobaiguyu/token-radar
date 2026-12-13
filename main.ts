// Token Radar entrypoint, written for the token-radar-01 bounty.
//
// What this program does, in order:
//   1. Locate the sealed DefiLlama snapshot the grader mounts at /input,
//      or the snapshot file a developer points at with --input.
//   2. Parse that snapshot and score every rankable pre-token protocol
//      with the radar-2 model that lives in lib/model.ts.
//   3. Refuse to continue if the resulting board breaks a gate rule,
//      because a board the gate refuses is worse than no board at all.
//   4. Write board.json and data.js into the output directory, copy the
//      static dashboard and the three screenshots beside them, and only
//      then build dossier.json, since the scorer rebuilds the dossier
//      from the finished output tree and compares the bytes.
//
// The dashboard itself never touches the network. It is three plain
// files (index.html, app.css, app.js) plus the data.js written here,
// so the whole entry can be judged offline from a sealed snapshot.
//
// Local run, outside the grader container:
//   mkdir -p out
//   MAKEFUN_OUTPUT_DIR=out node main.ts --input <path-to-snapshot.json>
//
// Node 22.18 or newer (native TypeScript stripping), standard library
// only, nothing to install.

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { boardIssue, buildRadar, dataScript, parseSnapshot } from './lib/model.ts';
import { buildDossier } from './vendor/makefun-board.ts';

// Directory this file sits in, so dashboard/ and screenshots/ are found
// relative to the entry itself rather than the caller's working folder.
const entryRoot = fileURLToPath(new URL('.', import.meta.url));

// Caps the scorer applies to the dossier. The text cap decides how much
// dashboard source the judge reads; the screenshot caps refuse oversize
// images instead of silently trimming them.
const DOSSIER_TEXT_CAP_BYTES = 65_536;
const DOSSIER_SCREENSHOT_CAPS = { max: 4, max_bytes: 524_288 };
const DOSSIER_DASHBOARD_CAPS = { max_files: 400, max_bytes: 4_194_304 };

// Screenshot names stay boring on purpose: letters, digits, dot,
// underscore and hyphen, never a path separator or a leading dot.
const SCREENSHOT_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/**
 * Read one `--name value` or `--name=value` flag from the command line.
 * Returns the fallback when the flag is absent or has no value after it,
 * so a trailing flag can never swallow the next argument by accident.
 */
function flagValue(flagName: string, fallback: string): string {
  const argv = process.argv;
  const spacedIndex = argv.indexOf(`--${flagName}`);
  if (
    spacedIndex >= 0 &&
    spacedIndex + 1 < argv.length &&
    !argv[spacedIndex + 1]!.startsWith('--')
  ) {
    return argv[spacedIndex + 1]!;
  }
  const equalsPrefix = `--${flagName}=`;
  const equalsForm = argv.find((item) => item.startsWith(equalsPrefix));
  if (equalsForm !== undefined) {
    return equalsForm.slice(equalsPrefix.length);
  }
  return fallback;
}

/** Print one clear failure line to stderr and stop with a chosen code. */
function fail(message: string, exitCode: number): never {
  process.stderr.write(`token radar: ${message}\n`);
  process.exit(exitCode);
}

// The snapshot argument may name the JSON file itself or the directory
// holding it; the grader mounts a directory, a developer passes a file.
const inputArgument = flagValue('input', '/input');
const snapshotPath = inputArgument.endsWith('.json')
  ? inputArgument
  : join(inputArgument, 'snapshot.json');

if (!existsSync(snapshotPath)) {
  fail(
    `no snapshot at ${snapshotPath}; pass --input <snapshot.json|directory> ` +
      'or mount the sealed /input directory',
    2,
  );
}

// Output goes to /output in the grader. MAKEFUN_OUTPUT_DIR and the
// --output flag exist so the same program runs unchanged on a laptop.
const outputDir = flagValue('output', process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

// Parse first, score second, validate third. Keeping those steps apart
// means a malformed snapshot, a model bug and a gate refusal each fail
// with their own message instead of one vague crash.
const snapshot = parseSnapshot(readFileSync(snapshotPath, 'utf8'));
const { board, radar } = buildRadar(snapshot);
const gateProblem = boardIssue(board, snapshot);
if (gateProblem !== null) {
  fail(`the model produced a board the gate refuses: ${gateProblem}`, 1);
}

mkdirSync(outputDir, { recursive: true });

/**
 * Copy every regular file from one flat directory into another.
 * Dotfiles are skipped, subdirectories are ignored, and the names that
 * were actually copied come back so the caller can count screenshots.
 */
function copyFlatDirectory(sourceDir: string, targetDir: string): string[] {
  if (!existsSync(sourceDir)) {
    return [];
  }
  mkdirSync(targetDir, { recursive: true });
  const copiedNames: string[] = [];
  for (const entryName of readdirSync(sourceDir)) {
    if (entryName.startsWith('.')) {
      continue;
    }
    const sourcePath = join(sourceDir, entryName);
    if (!statSync(sourcePath).isFile()) {
      continue;
    }
    copyFileSync(sourcePath, join(targetDir, entryName));
    copiedNames.push(entryName);
  }
  return copiedNames;
}

const dashboardFiles = copyFlatDirectory(
  join(entryRoot, 'dashboard'),
  join(outputDir, 'dashboard'),
);
const screenshotFiles = copyFlatDirectory(
  join(entryRoot, 'screenshots'),
  join(outputDir, 'screenshots'),
);

// Validate the static deliverable before writing any generated file, so
// a broken dashboard or screenshot set fails without leaving a partial
// board behind for a scorer to misread.
for (const required of ['index.html', 'app.css', 'app.js']) {
  if (!dashboardFiles.includes(required)) {
    fail(`dashboard/ is missing ${required}`, 1);
  }
}

// Three screenshots are part of the deliverable, not decoration: the
// board, one protocol detail view, and one filtered view.
if (screenshotFiles.length < 3) {
  fail(
    `screenshots/ holds ${screenshotFiles.length} image(s); ` +
      'hand in 3: the board, a detail view and a filtered view',
    1,
  );
}
for (const screenshotName of screenshotFiles) {
  if (!SCREENSHOT_NAME_PATTERN.test(screenshotName)) {
    fail(
      `screenshots/${screenshotName}: names may use letters, digits ` +
        'and . _ -, between 1 and 128 characters',
      1,
    );
  }
}

// board.json is the machine-readable ranking: one row per protocol,
// already sorted by implied value, watchlist protocols included.
writeFileSync(join(outputDir, 'board.json'), `${JSON.stringify({ rows: board })}\n`);

// data.js carries the same board in a form the static dashboard can
// load from disk with a plain script tag and no fetch call.
writeFileSync(join(outputDir, 'data.js'), dataScript(radar));

// Dossier last, always. It summarises the output tree as it stands, so
// writing it earlier would describe files that were not finished yet.
const dossierText = buildDossier(outputDir, {
  text_max_bytes: DOSSIER_TEXT_CAP_BYTES,
  screenshots: DOSSIER_SCREENSHOT_CAPS,
  dashboard: DOSSIER_DASHBOARD_CAPS,
});
writeFileSync(join(outputDir, 'dossier.json'), dossierText);

// A short human summary: how much went in, how much was scored, and
// exactly which files were written, so a local run is easy to verify.
process.stdout.write(
  `token radar: ${snapshot.protocols.length} protocols in the snapshot, ` +
    `${snapshot.watchlist.length} on the watchlist, ` +
    `${board.length} rows scored ` +
    `(${radar.accounting.accounted_protocols} accounted)\n`,
);
process.stdout.write(
  `token radar: wrote board.json, data.js, dashboard/ ` +
    `(${dashboardFiles.length} files), screenshots/ ` +
    `(${screenshotFiles.length} images) and dossier.json under ${outputDir}\n`,
);
