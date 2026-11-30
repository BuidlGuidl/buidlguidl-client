import { execSync, spawn } from "child_process";
import os from "os";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { dirname } from "path";
import { initializeMonitoring } from "./monitor.js";
import { installMacLinuxClient } from "./ethereum_client_scripts/install.js";
import { initializeWebSocketConnection } from "./webSocketConnection.js";
import {
  executionClient,
  executionType,
  debugTrace,
  proofs,
  addInterfoldReceipts,
  tor,
  consensusClient,
  executionPeerPort,
  consensusPeerPorts,
  consensusCheckpoint,
  installDir,
  owner,
  saveOptionsToFile,
  deleteOptionsFile,
} from "./commandLineOptions.js";
import {
  setTelegramAlertIdentifier,
  sendTelegramAlert,
} from "./telegramAlert.js";
import {
  fetchBGExecutionPeers,
  configureBGExecutionPeers,
  fetchBGConsensusPeers,
  configureBGConsensusPeers,
} from "./ethereum_client_scripts/configureBGPeers.js";
import { getVersionNumber } from "./ethereum_client_scripts/install.js";
import {
  ensureRethSnapshot,
  getRethDatadir,
  resolveRethExecutionType,
} from "./ethereum_client_scripts/rethSnapshot.js";
import { removeStaleRethPruneConfig } from "./ethereum_client_scripts/rethPruneConfig.js";
import { resolveGethExecutionType } from "./ethereum_client_scripts/gethExecutionType.js";
import { restoreRethReceipts } from "./ethereum_client_scripts/rethReceiptRestore.js";
import { debugToFile } from "./helpers.js";
import {
  installTor,
  startTor,
  stopTor,
  waitForOnionAddress,
} from "./ethereum_client_scripts/tor.js";
import {
  selectCheckpointUrlForLighthouse,
  selectCheckpointUrlForPrysm,
} from "./checkpointHealthCheck.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const lockFilePath = path.join(installDir, "ethereum_clients", "script.lock");

// const CONFIG = {
//   debugLogPath: path.join(installDir, "ethereum_clients", "debugIndex.log"),
// };

function createJwtSecret(jwtDir) {
  if (!fs.existsSync(jwtDir)) {
    console.log(`\nCreating '${jwtDir}'`);
    fs.mkdirSync(jwtDir, { recursive: true });
  }

  if (!fs.existsSync(`${jwtDir}/jwt.hex`)) {
    console.log("Generating JWT.hex file.");
    execSync(`cd "${jwtDir}" && openssl rand -hex 32 > jwt.hex`, {
      stdio: "inherit",
    });
  }
}

let executionChild;
let consensusChild;

let executionExited = false;
let consensusExited = false;

let isExiting = false;

function handleExit(exitType) {
  if (isExiting) return; // Prevent multiple calls

  // Check if the current process PID matches the one in the lockfile
  try {
    const lockFilePid = fs.readFileSync(lockFilePath, "utf8");
    if (parseInt(lockFilePid) !== process.pid) {
      console.log(
        `This client process (${process.pid}) is not the first instance launched. Closing dashboard view without killing clients.`
      );
      process.exit(0);
    }
  } catch (error) {
    console.error("Error reading lockfile:", error);
    process.exit(1);
  }

  isExiting = true;

  console.log(`\n\n🛰️  Received exit signal: ${exitType}\n`);

  if (tor) stopTor();

  deleteOptionsFile();
  debugToFile(`handleExit(): deleteOptionsFile() has been called`);

  try {
    // Check if both child processes have exited
    const checkExit = () => {
      if (executionExited && consensusExited) {
        console.log("\n👍 Both clients exited!");
        removeLockFile();
        process.exit(0);
      }
    };

    // Handle execution client exit
    const handleExecutionExit = (code) => {
      if (!executionExited) {
        executionExited = true;
        console.log(`🫡 Execution client exited with code ${code}`);
        checkExit();
      }
    };

    // Handle consensus client exit
    const handleConsensusExit = (code) => {
      if (!consensusExited) {
        consensusExited = true;
        console.log(`🫡 Consensus client exited with code ${code}`);
        checkExit();
      }
    };

    // Handle execution client close
    const handleExecutionClose = (code) => {
      if (!executionExited) {
        executionExited = true;
        console.log(`🫡 Execution client closed with code ${code}`);
        checkExit();
      }
    };

    // Handle consensus client close
    const handleConsensusClose = (code) => {
      if (!consensusExited) {
        consensusExited = true;
        console.log(`🫡 Consensus client closed with code ${code}`);
        checkExit();
      }
    };

    // Ensure event listeners are set before killing the processes
    if (executionChild && !executionExited) {
      executionChild.on("exit", handleExecutionExit);
      executionChild.on("close", handleExecutionClose);
    } else {
      executionExited = true;
    }

    if (consensusChild && !consensusExited) {
      consensusChild.on("exit", handleConsensusExit);
      consensusChild.on("close", handleConsensusClose);
    } else {
      consensusExited = true;
    }

    // Send the kill signals after setting the event listeners
    if (executionChild && !executionExited) {
      console.log("⌛️ Exiting execution client...");
      setTimeout(() => {
        executionChild.kill("SIGINT");
      }, 750);
    }

    if (consensusChild && !consensusExited) {
      console.log("⌛️ Exiting consensus client...");
      setTimeout(() => {
        consensusChild.kill("SIGINT");
      }, 750);
    }

    // Initial check in case both children are already not running
    checkExit();

    // Periodically check if both child processes have exited
    const intervalId = setInterval(() => {
      checkExit();
      // Clear interval if both clients have exited
      if (executionExited && consensusExited) {
        clearInterval(intervalId);
      }
    }, 1000);
  } catch (error) {
    console.log("Error from handleExit()", error);
  }
}

// Modify existing listeners
process.on("SIGINT", () => handleExit("SIGINT"));
process.on("SIGTERM", () => handleExit("SIGTERM"));
process.on("SIGHUP", () => handleExit("SIGHUP"));
process.on("SIGUSR2", () => handleExit("SIGUSR2"));

// Modify the exit listener
process.on("exit", (code) => {
  if (!isExiting) {
    handleExit("exit");
  }
});

// This helps catch uncaught exceptions
process.on("uncaughtException", (error) => {
  console.error("Uncaught Exception:", error);
  handleExit("uncaughtException");
});

// This helps catch unhandled promise rejections
process.on("unhandledRejection", (reason, promise) => {
  console.error("Unhandled Rejection at:", promise, "reason:", reason);
  handleExit("unhandledRejection");
});

let bgConsensusPeers = [];
let bgConsensusAddrs;

async function startClient(
  clientName,
  executionType,
  installDir,
  checkpointUrl = null
) {
  let clientCommand,
    clientArgs = [];

  if (clientName === "geth") {
    clientArgs.push("--executionpeerport", executionPeerPort);
    clientArgs.push("--executiontype", executionType);
    if (debugTrace) clientArgs.push("--debugtrace");
    clientCommand = path.join(__dirname, "ethereum_client_scripts/geth.js");
  } else if (clientName === "reth") {
    clientArgs.push("--executionpeerport", executionPeerPort);
    clientArgs.push("--executiontype", executionType);
    if (debugTrace) clientArgs.push("--debugtrace");
    if (proofs) clientArgs.push("--proofs");
    clientCommand = path.join(__dirname, "ethereum_client_scripts/reth.js");
  } else if (clientName === "prysm") {
    bgConsensusPeers = await fetchBGConsensusPeers();
    bgConsensusAddrs = await configureBGConsensusPeers(consensusClient);

    if (bgConsensusPeers.length > 0) {
      clientArgs.push("--bgconsensuspeers", bgConsensusPeers);
    }

    if (bgConsensusAddrs != null) {
      clientArgs.push("--bgconsensusaddrs", bgConsensusAddrs);
    }

    if (checkpointUrl != null) {
      clientArgs.push("--consensuscheckpoint", checkpointUrl);
    }

    clientArgs.push("--consensuspeerports", consensusPeerPorts);

    clientCommand = path.join(__dirname, "ethereum_client_scripts/prysm.js");
  } else if (clientName === "lighthouse") {
    bgConsensusPeers = await fetchBGConsensusPeers();
    bgConsensusAddrs = await configureBGConsensusPeers(consensusClient);

    if (bgConsensusPeers.length > 0) {
      clientArgs.push("--bgconsensuspeers", bgConsensusPeers);
    }

    if (bgConsensusAddrs != null) {
      clientArgs.push("--bgconsensusaddrs", bgConsensusAddrs);
    }

    if (checkpointUrl != null) {
      clientArgs.push("--consensuscheckpoint", checkpointUrl);
    }
    clientArgs.push("--consensuspeerports", consensusPeerPorts);

    clientCommand = path.join(
      __dirname,
      "ethereum_client_scripts/lighthouse.js"
    );
  } else {
    clientCommand = path.join(
      installDir,
      "ethereum_clients",
      clientName,
      clientName
    );
  }

  clientArgs.push("--directory", installDir);

  const child = spawn("node", [clientCommand, ...clientArgs], {
    stdio: ["inherit", "pipe", "inherit"],
    cwd: process.env.HOME,
    env: { ...process.env, INSTALL_DIR: installDir },
  });

  if (clientName === "geth" || clientName === "reth") {
    executionChild = child;
  } else if (clientName === "prysm" || clientName === "lighthouse") {
    consensusChild = child;
  }

  child.on("exit", (code) => {
    console.log(`🫡 ${clientName} process exited with code ${code}`);

    // Send telegram alert if client exited unexpectedly (not user-initiated shutdown)
    // Only send alert if isExiting is false, meaning the user didn't close the script
    if (!isExiting && code !== null) {
      const machineId = os.hostname();
      const clientNameCapitalized =
        clientName.charAt(0).toUpperCase() + clientName.slice(1);
      const alertMessage = `🔴 ${clientNameCapitalized} crashed on ${machineId} with exit code ${code}!`;
      sendTelegramAlert("crash", alertMessage).catch((err) => {
        debugToFile(
          `startClient(): Failed to send crash alert - ${err.message}`
        );
      });
    }

    if (clientName === "geth" || clientName === "reth") {
      executionExited = true;
    } else if (clientName === "prysm" || clientName === "lighthouse") {
      consensusExited = true;
    }
  });

  child.on("error", (err) => {
    console.log(`Error from start client: ${err.message}`);
  });

  console.log(clientName, "started");

  child.stdout.on("error", (err) => {
    console.error(`Error on stdout of ${clientName}: ${err.message}`);
  });
}

function isAlreadyRunning() {
  try {
    if (fs.existsSync(lockFilePath)) {
      const pid = fs.readFileSync(lockFilePath, "utf8");
      try {
        process.kill(pid, 0);
        return true;
      } catch (e) {
        if (e.code === "ESRCH") {
          fs.unlinkSync(lockFilePath);
          return false;
        }
        throw e;
      }
    }
    return false;
  } catch (err) {
    console.error("Error checking for existing process:", err);
    return false;
  }
}

function createLockFile() {
  fs.writeFileSync(lockFilePath, process.pid.toString(), "utf8");
  // console.log(process.pid.toString())
}

function removeLockFile() {
  if (fs.existsSync(lockFilePath)) {
    fs.unlinkSync(lockFilePath);
  }
}

const jwtDir = path.join(installDir, "ethereum_clients", "jwt");
const platform = os.platform();

if (["darwin", "linux"].includes(platform)) {
  installMacLinuxClient(executionClient, platform);
  installMacLinuxClient(consensusClient, platform);
}
// } else if (platform === "win32") {
//   installWindowsExecutionClient(executionClient);
//   installWindowsConsensusClient(consensusClient);
// }

let messageForHeader = "";
let runsClient = false;

createJwtSecret(jwtDir);

// Initialize Telegram alert identifier if owner is provided
if (owner) {
  setTelegramAlertIdentifier(owner);
}

const executionClientVer = getVersionNumber(executionClient);
const consensusClientVer = getVersionNumber(consensusClient);

const wsConfig = {
  executionClient: executionClient,
  consensusClient: consensusClient,
  executionClientVer: executionClientVer,
  consensusClientVer: consensusClientVer,
};

if (!isAlreadyRunning()) {
  deleteOptionsFile();
  createLockFile();

  // An existing database's recorded type wins over the --archive flag, so a
  // start that forgets the flag can't turn an archive node into a pruning full
  // node. Everything below uses this, not the raw flag.
  const nodeExecutionType =
    executionClient === "reth"
      ? resolveRethExecutionType({ installDir, requested: executionType })
      : resolveGethExecutionType({ installDir, requested: executionType });

  // BLOCKING: if reth needs a database snapshot, download it now — before the
  // monitoring dashboard launches — so the user sees reth's native download
  // output on the terminal instead of having the TUI immediately cover it up.
  if (executionClient === "reth") {
    try {
      await ensureRethSnapshot({
        installDir,
        executionType: nodeExecutionType,
      });
    } catch (err) {
      if (isExiting) process.exit(0);
      isExiting = true; // prevent the exit handler from re-running handleExit
      console.error(`\n❌ reth snapshot download failed: ${err.message}`);
      console.error(
        "   reth was not started. Re-run the client to resume/retry the snapshot.\n"
      );
      debugToFile(`ensureRethSnapshot(): ${err.message}`);
      deleteOptionsFile();
      removeLockFile();
      process.exit(1);
    }
  }

  // BLOCKING, opt-in (--add-interfold-receipts): add the receipt history an Interfold
  // ciphernode needs. Runs before reth starts because it moves files into reth's
  // static_files directory.
  if (addInterfoldReceipts) {
    if (executionClient !== "reth") {
      console.log(
        "\n[bg] --add-interfold-receipts only applies to reth; ignoring it for geth.\n"
      );
    } else {
      try {
        await restoreRethReceipts({ installDir });
      } catch (err) {
        if (isExiting) process.exit(0);
        isExiting = true; // prevent the exit handler from re-running handleExit
        console.error(`\n❌ reth receipt restore failed: ${err.message}`);
        console.error(
          "   reth was not started. Re-run with --add-interfold-receipts to resume, or without it to start as before.\n"
        );
        debugToFile(`restoreRethReceipts(): ${err.message}`);
        deleteOptionsFile();
        removeLockFile();
        process.exit(1);
      }
    }
  }

  // BLOCKING: an archive node must not start with prune segments left in
  // reth.toml by an earlier start without --archive. Reth has no CLI flag that
  // turns pruning off, and with no prune flags it uses reth.toml's.
  if (executionClient === "reth" && nodeExecutionType === "archive") {
    try {
      removeStaleRethPruneConfig(getRethDatadir(installDir));
    } catch (err) {
      isExiting = true; // prevent the exit handler from re-running handleExit
      console.error(
        `\n❌ Could not remove pruning config from this archive node's reth.toml: ${err.message}`
      );
      console.error(
        "   reth was not started, so it can't prune any more history. Remove the [prune] sections from reth.toml and re-run.\n"
      );
      debugToFile(`removeStaleRethPruneConfig(): ${err.message}`);
      deleteOptionsFile();
      removeLockFile();
      process.exit(1);
    }
  }

  // Select best checkpoint URL if user didn't provide one
  let selectedCheckpointUrl = consensusCheckpoint;
  if (!selectedCheckpointUrl) {
    if (consensusClient === "lighthouse") {
      selectedCheckpointUrl = await selectCheckpointUrlForLighthouse(
        installDir,
        null
      );
    } else if (consensusClient === "prysm") {
      selectedCheckpointUrl = await selectCheckpointUrlForPrysm(
        installDir,
        null
      );
    }

    // Give users time to see the selected checkpoint URL before logs start
    if (selectedCheckpointUrl) {
      const spinnerFrames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
      const startDelay = 10000; // 10 seconds
      const updateInterval = 100; // Update spinner every 100ms
      const totalFrames = startDelay / updateInterval;

      process.stdout.write("\n⏳ Starting clients in 10 seconds ");

      for (let i = 0; i < totalFrames; i++) {
        const spinnerChar = spinnerFrames[i % spinnerFrames.length];
        process.stdout.write(
          `\r⏳ Starting clients in 10 seconds ${spinnerChar}`
        );
        await new Promise((resolve) => setTimeout(resolve, updateInterval));
      }

      process.stdout.write("\r⏳ Starting clients in 10 seconds ✓\n\n");
    }
  } else {
    console.log(
      `\n✅ Using user-provided checkpoint URL: ${selectedCheckpointUrl}`
    );
    console.log("   (skipping health checks per user request)\n");
  }

  await startClient(executionClient, nodeExecutionType, installDir);
  await startClient(
    consensusClient,
    nodeExecutionType,
    installDir,
    selectedCheckpointUrl
  );

  // Opt-in (--tor): serve the node's RPC as a Tor onion service. A failure
  // here never stops the node; it only leaves the onion off.
  if (tor) {
    try {
      installTor(installDir);
      startTor(installDir);
      const onion = await waitForOnionAddress(installDir);
      if (onion) {
        messageForHeader = `Tor RPC: http://${onion}`;
        console.log(`\n🧅 Tor RPC: http://${onion}\n`);
      } else {
        messageForHeader = "Tor RPC: starting (see ethereum_clients/tor/logs)";
      }
      debugToFile(`tor: onion ${onion}`);
    } catch (err) {
      console.error(`\n❌ Tor RPC not started: ${err.message}\n`);
      debugToFile(`tor: ${err.message}`);
    }
  }

  if (owner !== null) {
    initializeWebSocketConnection(wsConfig);
  }

  runsClient = true;
  saveOptionsToFile();
} else {
  messageForHeader = "Dashboard View (client already running)";
  runsClient = false;
  // Initialize WebSocket connection for secondary instances too
  if (owner !== null) {
    initializeWebSocketConnection(wsConfig);
  }
}

initializeMonitoring(
  messageForHeader,
  executionClient,
  consensusClient,
  executionClientVer,
  consensusClientVer,
  runsClient
);

let bgExecutionPeers = [];

setTimeout(async () => {
  bgExecutionPeers = await fetchBGExecutionPeers();
  await configureBGExecutionPeers(bgExecutionPeers);
}, 10000);

export { bgExecutionPeers, bgConsensusPeers };
