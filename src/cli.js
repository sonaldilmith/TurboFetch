#!/usr/bin/env node
'use strict';

/**
 * TurboFetch command line.
 *
 *   turbofetch get <url> [url...]   download now, live progress in the console
 *   turbofetch serve                start the engine + app window
 *   turbofetch hash <file>          sha256 of a file
 *   turbofetch version | help
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DownloadTask } = require('./engine/task');
const { TokenBucket } = require('./engine/tokenbucket');
const { formatBytes, formatEta, formatSpeed, sanitizeFilename } = require('./engine/util');

const COLOR = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code) => (s) => (COLOR ? `\u001b[${code}m${s}\u001b[0m` : String(s));
const dim = c('2');
const bold = c('1');
const green = c('32');
const red = c('31');
const yellow = c('33');

function parseArgs(argv) {
  const opts = { urls: [], flags: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-o' || arg === '--out') opts.flags.dir = argv[++i];
    else if (arg === '-n' || arg === '--name') opts.flags.name = argv[++i];
    else if (arg === '-c' || arg === '--connections') opts.flags.connections = Number(argv[++i]);
    else if (arg === '--retries') opts.flags.retries = Number(argv[++i]);
    else if (arg === '--limit') opts.flags.limit = Number(argv[++i]);
    else if (arg === '--proxy') opts.flags.proxy = argv[++i];
    else if (arg === '--user' || arg === '--auth') opts.flags.auth = argv[++i];
    else if (arg === '-q' || arg === '--quiet') opts.flags.quiet = true;
    else if (arg === '-h' || arg === '--help') opts.flags.help = true;
    else if (arg.startsWith('-')) opts.flags[arg.replace(/^--?/, '')] = true;
    else opts.urls.push(arg);
  }
  return opts;
}

function help() {
  console.log(`
${bold('TurboFetch')} — multithreaded, resumable download engine for Windows 10/11

${bold('Usage')}
  turbofetch get <url> [url...] [options]
  turbofetch serve [--no-open]
  turbofetch hash <file>
  turbofetch version

${bold('Options')}
  -o, --out <dir>          where to save (default: ~/Downloads)
  -n, --name <file>        save as this file name
  -c, --connections <n>    parallel connections per file (1-32, default 8)
      --retries <n>        retries per connection (default 3)
      --limit <KB/s>       global speed limit, 0 = unlimited
      --proxy <value>      auto (environment), none, or http://user:pass@host:port
      --user <user:pass>   origin Basic credentials
  -q, --quiet              no live progress line
  -h, --help               this text
`);
}

function bar(pct, width = 28) {
  const filled = Math.round((pct / 100) * width);
  return `${'█'.repeat(filled)}${dim('░'.repeat(width - filled))}`;
}

function line(task, state) {
  const pct = task.size ? (task.written / task.size) * 100 : 0;
  const size = task.size ? `${formatBytes(task.written)}/${formatBytes(task.size)}` : formatBytes(task.written);
  return `${bar(pct)} ${pct.toFixed(1).padStart(5)}%  ${size.padEnd(20)} ${formatSpeed(task.speed).padStart(11)}  ${
    state === 'downloading' ? `eta ${formatEta(task.speed && task.size ? (task.size - task.written) / task.speed : NaN)}` : state
  }`;
}

async function downloadOne(url, flags, index, total) {
  const task = new DownloadTask({
    url,
    dir: flags.dir ? path.resolve(flags.dir) : path.join(os.homedir(), 'Downloads'),
    filename: flags.name && total === 1 ? sanitizeFilename(flags.name) : null,
    connections: flags.connections || 8,
    retries: Number.isFinite(flags.retries) ? flags.retries : 3,
    bucket: flags.limit ? new TokenBucket(flags.limit * 1024) : null,
    proxy: flags.proxy || 'auto',
    auth: flags.auth || null,
  });

  if (total > 1) console.log(`\n${bold(`[${index + 1}/${total}]`)} ${dim(url)}`);

  let interrupted = false;
  const onInterrupt = () => {
    interrupted = true;
    task.pause();
    process.stdout.write('\n');
    console.log(yellow('Paused. Run the same command again to resume where it stopped.'));
  };
  process.once('SIGINT', onInterrupt);

  const timer = flags.quiet
    ? null
    : setInterval(() => {
        if (task.state === 'downloading' || task.state === 'probing') {
          process.stdout.write(`\r${line(task, task.state)}`);
        }
      }, 400);

  try {
    await task.start();
  } catch (err) {
    task.fail(err);
  } finally {
    if (timer) clearInterval(timer);
    process.removeListener('SIGINT', onInterrupt);
  }

  if (!flags.quiet) process.stdout.write('\r'.padEnd(1) + '\u001b[2K');

  if (task.state === 'completed') {
    const verified = task.checksum && task.checksum.ok ? ` ${green('✔')} ${dim(task.checksum.algo + ' verified')}` : '';
    console.log(`${green('✔')} ${bold(task.filename)} ${dim(`(${formatBytes(task.written)})`)}${verified}`);
    console.log(`  ${dim(task.dest)}`);
    return true;
  }
  if (task.state === 'paused' || interrupted) {
    console.log(`${yellow('⏸')} ${task.filename || url} paused at ${formatBytes(task.written)} — rerun to resume`);
    return false;
  }
  console.log(`${red('✖')} ${task.filename || url}: ${task.error || 'failed'}`);
  return false;
}

async function main() {
  const argv = process.argv.slice(2);
  let command = argv[0];

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    help();
    return;
  }

  if (command === 'version' || command === '--version' || command === '-v') {
    const pkg = require('../package.json');
    console.log(`TurboFetch ${pkg.version} · node ${process.version} · ${process.platform} ${os.arch()}`);
    return;
  }

  if (command === 'serve') {
    process.argv = [process.argv[0], 'app.js', ...argv.slice(1)];
    require('./server/app');
    return;
  }

  if (command === 'hash') {
    const file = argv[1];
    if (!file) {
      console.error('Give a file to hash.');
      process.exitCode = 1;
      return;
    }
    const crypto = require('node:crypto');
    const hash = crypto.createHash('sha256');
    await new Promise((resolve, reject) => {
      fs.createReadStream(path.resolve(file))
        .on('data', (chunk) => hash.update(chunk))
        .on('end', resolve)
        .on('error', reject);
    });
    console.log(hash.digest('hex'));
    return;
  }

  if (command === 'get' || command === 'download') argv.shift();
  else command = null;

  const opts = parseArgs(argv);
  if (opts.flags.help) return help();
  if (!opts.urls.length) {
    help();
    process.exitCode = 1;
    return;
  }

  let ok = 0;
  for (let i = 0; i < opts.urls.length; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    if (await downloadOne(opts.urls[i], opts.flags, i, opts.urls.length)) ok += 1;
  }

  if (opts.urls.length > 1) {
    console.log(`\n${ok}/${opts.urls.length} download(s) completed.`);
  }
  if (ok !== opts.urls.length) process.exitCode = 2;
}

main().catch((err) => {
  console.error(red(`Error: ${err && err.message ? err.message : err}`));
  process.exitCode = 1;
});
