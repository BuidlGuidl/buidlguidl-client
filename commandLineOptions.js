import os from "os";
import fs from "fs";
import minimist from "minimist";
import readlineSync from "readline-sync";
import { fileURLToPath } from "url";
import { dirname, join } from "path";
import {
  installMacLinuxClient,
  getVersionNumber,
  compareClientVersions,
  removeClient,
  latestGethVer,
  latestRethVer,
  latestLighthouseVer,
} from "./ethereum_client_scripts/install.js";
import { debugToFile } from "./helpers.js";

debugToFile(
  `\n\n\n\n\n\n--------------------------------------------------------------------------`
);
debugToFile(
  `----------------------------  CLIENT STARTED  ----------------------------`
);

/// Set default command line option values
let executionClient = "reth";
let executionType = "full";
let debugTrace = false;
let proofs = false;
let addInterfoldReceipts = false;
let tor = false;
let consensusClient = "lighthouse";
let executionPeerPort = 30303;
let consensusPeerPorts = [null, null];
let consensusCheckpoint = null;
let owner = null;

const filename = fileURLToPath(import.meta.url);
let installDir = dirname(filename);

const optionsFilePath = join(installDir, "options.json");

function showHelp() {
  console.log("");
  console.log(
    "  -e, --executionclient <client>            Specify the execution client ('reth' or 'geth')"
  );
  console.log("                                            Default: reth");
  console.log(
    "                                            Note: geth is only supported on Ubuntu/Linux\n"
  );
  console.log(
    "  -c, --consensusclient <client>            Specify the consensus client ('lighthouse' or 'prysm')"
  );
  console.log(
    "                                            Default: lighthouse\n"
  );
  console.log(
    "       --archive                            Perform an archive sync for the execution client\n"
  );
  console.log(
    "       --debug-trace                        Also serve the debug and trace RPC namespaces on port 8545 (off by default)"
  );
  console.log(
    "                                            Note: trace is reth only; these calls can be heavy\n"
  );
  console.log(
    "       --proofs                             Also give state proofs (eth_getProof) for the last 128 blocks, so a light client can check this node (off by default)"
  );
  console.log(
    "                                            Note: reth only; geth already does this\n"
  );
  console.log(
    "       --tor                                Also serve this node's RPC as a Tor onion service (off by default)"
  );
  console.log(
    "                                            Read-only calls + sending txs; OFAC-sanctioned addresses refused\n"
  );
  console.log(
    "       --add-interfold-receipts             Add the receipt history an Interfold ciphernode needs to a reth node synced before it was included (~200 GB)"
  );
  console.log(
    "                                            Note: reth only; new syncs already include it\n"
  );
  console.log(
    "  -ep, --executionpeerport <port>           Specify the execution peer port (must be a number)"
  );
  console.log("                                            Default: 30303\n");
  console.log(
    "  -cp, --consensuspeerports <port>,<port>   Specify the execution peer ports (must be two comma-separated numbers)"
  );
  console.log(
    "                                            lighthouse defaults: 9000,9001. prysm defaults: 12000,13000\n"
  );
  console.log(
    "  -cc, --consensuscheckpoint <url>          Specify a custom consensus checkpoint server URL"
  );
  console.log(
    "                                            If not provided, the fastest and most current checkpoint server will be automatically"
  );
  console.log(
    "                                            selected from 8 public servers (see: https://eth-clients.github.io/checkpoint-sync-endpoints)\n"
  );
  console.log(
    "  -d, --directory <path>                    Specify ethereum client executable, database, and logs directory"
  );
  console.log(
    "                                            Default: buidlguidl-client/ethereum_clients\n"
  );
  console.log(
    "  -o, --owner <eth address>                 Specify a owner eth address to opt in to the points system, distributed RPC network, and Telegram alerts"
  );
  console.log(
    `                                            To set up Telegram alerts for clients crashes, message /start to @BG_Client_Alert_Bot on Telegram\n`
  );
  console.log(
    "      --update                              Update the execution and consensus clients to the latest version."
  );
  console.log(
    `                                            Latest versions: Reth: ${latestRethVer}, Geth: ${latestGethVer}, Lighthouse: ${latestLighthouseVer}, (Prysm is handled by its executable automatically)\n`
  );
  console.log(
    "  -h, --help                                Display this help message and exit"
  );
  console.log("");
}

function isValidPath(p) {
  try {
    return fs.existsSync(p) && fs.statSync(p).isDirectory();
  } catch (err) {
    return false;
  }
}

// Function to save options to a file
function saveOptionsToFile() {
  const options = {
    executionClient,
    consensusClient,
    executionPeerPort,
    consensusPeerPorts,
    consensusCheckpoint,
    installDir,
    owner,
    debugTrace,
    proofs,
    tor,
  };
  fs.writeFileSync(optionsFilePath, JSON.stringify(options), "utf8");
}

// Function to load options from a file
function loadOptionsFromFile() {
  if (fs.existsSync(optionsFilePath)) {
    const options = JSON.parse(fs.readFileSync(optionsFilePath, "utf8"));
    return options;
  } else {
    debugToFile(`loadOptionsFromFile(): Options file not found`);
  }
}

// Check if the options file already exists
let optionsLoaded = false;
if (fs.existsSync(optionsFilePath)) {
  try {
    const options = loadOptionsFromFile();
    executionClient = options.executionClient;
    consensusClient = options.consensusClient;
    executionPeerPort = options.executionPeerPort;
    consensusPeerPorts = options.consensusPeerPorts;
    consensusCheckpoint = options.consensusCheckpoint;
    installDir = options.installDir;
    owner = options.owner;
    debugTrace = options.debugTrace === true;
    proofs = options.proofs === true;
    tor = options.tor === true;
    optionsLoaded = true;

    // Check if loaded geth option is being used on macOS (not supported)
    if (executionClient === "geth" && os.platform() === "darwin") {
      console.log("");
      console.log("❌ Error: Geth is currently not supported on macOS.");
      console.log("🔄 Please use 'reth' as your execution client instead:");
      console.log("");
      process.exit(1);
    }
  } catch (error) {
    debugToFile(`Failed to load options from file: ${error}`);
  }
}

function deleteOptionsFile() {
  try {
    if (fs.existsSync(optionsFilePath)) {
      fs.unlinkSync(optionsFilePath);
    }
  } catch (error) {
    debugToFile(`deleteOptionsFile(): ${error}`);
  }
}

// Preprocess arguments to handle "-ep" and "-cp" as aliases
const args = process.argv.slice(2).flatMap((arg) => {
  if (arg === "-ep") {
    return "--executionpeerport";
  } else if (arg === "-cp") {
    return "--consensuspeerports";
  } else if (arg === "-cc") {
    return "--consensuscheckpoint";
  }
  return arg;
});

// If options were not loaded from the file, process command-line arguments
if (!optionsLoaded) {
  const argv = minimist(args, {
    string: [
      "e",
      "executionclient",
      "c",
      "consensusclient",
      "executionpeerport",
      "consensuspeerports",
      "consensuscheckpoint",
      "d",
      "directory",
      "o",
      "owner",
    ],
    alias: {
      e: "executionclient",
      c: "consensusclient",
      d: "directory",
      o: "owner",
      h: "help",
    },
    boolean: ["h", "help", "update", "archive", "debug-trace", "proofs", "tor", "add-interfold-receipts"],
    unknown: (option) => {
      console.log(`Invalid option: ${option}`);
      showHelp();
      process.exit(1);
    },
  });

  if (argv.executionclient) {
    executionClient = argv.executionclient;
    if (executionClient !== "reth" && executionClient !== "geth") {
      console.log(
        "Invalid option for --executionclient (-e). Use 'reth' or 'geth'."
      );
      process.exit(1);
    }
  }

  // Check if geth is being used on macOS (not supported)
  if (executionClient === "geth" && os.platform() === "darwin") {
    console.log("");
    console.log("❌ Error: Geth is currently not supported on macOS.");
    console.log("🔄 Please use 'reth' as your execution client instead:");
    console.log("");
    process.exit(1);
  }

  if (argv.archive) {
    executionType = "archive";
  }

  if (argv["debug-trace"]) {
    debugTrace = true;
  }

  if (argv.proofs) {
    proofs = true;
  }

  if (argv.tor) {
    tor = true;
  }

  // One-shot: not saved to options.json, so it only runs when passed.
  if (argv["add-interfold-receipts"]) {
    addInterfoldReceipts = true;
  }

  if (argv.consensusclient) {
    consensusClient = argv.consensusclient;
    if (consensusClient !== "lighthouse" && consensusClient !== "prysm") {
      console.log(
        "Invalid option for --consensusclient (-c). Use 'lighthouse' or 'prysm'."
      );
      process.exit(1);
    }
  }

  if (argv.executionpeerport) {
    executionPeerPort = parseInt(argv.executionpeerport, 10);
    if (executionPeerPort === "number" && !isNaN(executionPeerPort)) {
      console.log(
        "Invalid option for --executionpeerport (-ep). Must be a number."
      );
      process.exit(1);
    }
  }

  if (argv.consensuspeerports) {
    consensusPeerPorts = argv.consensuspeerports
      .split(",")
      .map((port) => parseInt(port.trim(), 10));

    // Check if there are exactly two ports and if both are valid numbers
    if (consensusPeerPorts.length !== 2 || consensusPeerPorts.some(isNaN)) {
      console.log(
        "Invalid option for --consensuspeerports (-cp). Must be two comma-separated numbers (e.g., 9000,9001)."
      );
      process.exit(1);
    }
  }

  if (argv.consensuscheckpoint) {
    consensusCheckpoint = argv.consensuscheckpoint;
  }

  if (argv.directory) {
    installDir = argv.directory;
    if (!isValidPath(installDir)) {
      console.log(
        `Invalid option for --directory (-d). '${installDir}' is not a valid path.`
      );
      process.exit(1);
    }
  }

  if (argv.owner) {
    owner = argv.owner;
  }

  if (argv.update) {
    // Get list of installed clients from directory
    const clientsDir = join(installDir, "ethereum_clients");
    const clients = fs.existsSync(clientsDir)
      ? fs
          .readdirSync(clientsDir)
          .filter((dir) => fs.statSync(join(clientsDir, dir)).isDirectory())
      : [];

    for (const client of clients) {
      if (client !== "prysm" && client !== "jwt") {
        const installedVersion = getVersionNumber(client);

        // Skip if no version number found
        if (!installedVersion) {
          console.log(
            `⚠️  Could not determine version for ${client}, skipping update check.`
          );
          continue;
        }

        const [isLatest, latestVersion] = compareClientVersions(
          client,
          installedVersion
        );
        if (isLatest) {
          console.log(
            `\n✅ The currently installed ${client} version (${installedVersion}) is the latest available.`
          );
        } else {
          console.log(
            `\n❓ An updated version of ${client} is available. ${installedVersion} is currently installed. Would you like to update to ${latestVersion}? (y/yes)`
          );

          const answer = readlineSync.question("");
          if (answer.toLowerCase() === "y" || answer.toLowerCase() === "yes") {
            console.log(`Removing old version of ${client}`);
            removeClient(client);

            const platform = os.platform();
            if (["darwin", "linux"].includes(platform)) {
              installMacLinuxClient(client, platform);
            }
            console.log("");
            console.log(`👍 Updated ${client} to ${latestVersion}`);
          } else {
            console.log("Update cancelled.");
          }
        }
      }
    }
    process.exit(0);
  }

  if (argv.help) {
    showHelp();
    process.exit(0);
  }

  if (
    consensusPeerPorts.every((port) => port === null) &&
    consensusClient === "lighthouse"
  ) {
    consensusPeerPorts = [9000, 9001];
  }

  if (
    consensusPeerPorts.every((port) => port === null) &&
    consensusClient === "prysm"
  ) {
    consensusPeerPorts = [12000, 13000];
  }
}

export {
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
};
