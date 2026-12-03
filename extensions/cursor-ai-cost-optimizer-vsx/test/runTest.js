const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('node:child_process');
const { runTests, downloadAndUnzipVSCode } = require('@vscode/test-electron');

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cco-vsc-'));
  try {
    const downloadedExecutablePath = await downloadAndUnzipVSCode(process.env.CCO_VSCODE_VERSION || undefined);
    // Launch the Electron binary directly. The `bin/code` shell wrapper (used previously for WSL)
    // exits 0 without starting the extension host on recent VS Code builds, which makes the run
    // look green while executing zero tests. Set CCO_VSCODE_USE_CLI=1 to opt back into the wrapper.
    const wslCliCandidate = path.resolve(path.dirname(downloadedExecutablePath), 'bin', 'code');
    const vscodeExecutablePath =
      process.env.CCO_VSCODE_USE_CLI === '1' && fs.existsSync(wslCliCandidate)
        ? wslCliCandidate
        : downloadedExecutablePath;

    const extensionDevelopmentPath = path.resolve(__dirname, '..');
    const extensionTestsPath = path.resolve(__dirname, './suite/index.js');
    const workspacePath = path.join(temp, 'workspace');
    fs.cpSync(path.resolve(__dirname, '../test-fixtures/workspace'), workspacePath, {
      recursive: true,
      filter: (file) => !['.cursor', '.ai'].includes(path.basename(file)),
    });
    // Fake Cursor CLI so discovery is deterministic and offline; the extension only writes under the fixture's .cursor/.

    // Short user-data-dir: VS Code puts a unix socket in it and macOS caps socket paths at 103 chars.
    const userDataDir = path.join(temp, 'user');
    const fakeAgent = require('./fixtures/fake-agent-path.js');
    fs.mkdirSync(path.join(userDataDir, 'User'), { recursive: true });
    fs.writeFileSync(path.join(userDataDir, 'User', 'settings.json'), JSON.stringify({ 'costOptimizer.chat.cliPath': fakeAgent }));
    const resultFile = path.join(temp, 'tests-passed');
    await runTests({
      vscodeExecutablePath,
      extensionDevelopmentPath,
      extensionTestsPath,
      launchArgs: [workspacePath, '--disable-extensions', '--user-data-dir', userDataDir],
      extensionTestsEnv: {
        DONT_PROMPT_WSL_INSTALL: '1',
        CCO_DISABLE_AUTO_ENABLE: '1',
        VSCODE_IPC_HOOK_CLI: '',
        CCO_CURSOR_AGENT_BIN: fakeAgent,
        CCO_TEST_RESULT: resultFile,
      },
    });
    if (!fs.existsSync(resultFile) || Number(fs.readFileSync(resultFile, 'utf8')) < 1) {
      throw new Error('VS Code exited without running an integration test');
    }
  } catch (error) {
    console.error('Failed to run integration tests');
    console.error(error);
    process.exitCode = 1;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
  const session = spawnSync('xvfb-run', ['-a', process.execPath, __filename], { stdio: 'inherit' });
  if (session.error) console.error(session.error.message);
  process.exitCode = session.status ?? 1;
} else {
  void main();
}
