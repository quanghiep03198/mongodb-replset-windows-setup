const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const root = path.resolve(__dirname, "..");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function reservePorts(count) {
  const servers = [];
  for (let i = 0; i < count; i++) {
    const server = net.createServer();
    await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    servers.push(server);
  }
  const ports = servers.map(server => server.address().port);
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  return ports;
}

function mongo(port, expression) {
  return spawnSync("mongosh", ["--quiet", "--host", "127.0.0.1", "--port", String(port), "--eval", expression],
    { encoding: "utf8", timeout: 20000, maxBuffer: 20 * 1024 * 1024, windowsHide: true });
}

async function waitFor(check, description, timeout = 90000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(1000);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function exerciseSetup(existing) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "mongo-replset-test-"));
  const processes = [];
  const ports = await reservePorts(3);
  const setName = "rsIntegration";
  try {
    for (const port of ports) {
      const bin = path.join(base, String(port), "bin");
      const data = path.join(base, String(port), "data");
      fs.mkdirSync(bin, { recursive: true });
      fs.mkdirSync(data, { recursive: true });
      const config = path.join(bin, "mongod.conf");
      fs.writeFileSync(config, `storage:\n  dbPath: '${data}'\nnet:\n  bindIp: 127.0.0.1\n  port: ${port}\nreplication:\n  replSetName: ${setName}\n`);
      const proc = spawn("mongod", ["--config", config], { stdio: "ignore", windowsHide: true });
      processes.push(proc);
    }
    for (const port of ports) {
      await waitFor(() => mongo(port, "db.adminCommand({ping:1}).ok").stdout.trim() === "1", `node ${port}`);
    }
    if (existing) {
      const init = mongo(ports[1], `print(EJSON.stringify(rs.initiate({_id:"${setName}",members:[{_id:0,host:"127.0.0.1:${ports[1]}"},{_id:1,host:"127.0.0.1:${ports[2]}"}]})))`);
      assert.equal(init.status, 0, init.stderr);
      assert.equal(JSON.parse(init.stdout).ok, 1, init.stdout);
      await waitFor(() => mongo(ports[1], "db.hello().isWritablePrimary").stdout.trim() === "true", "initial primary");
      const rw = mongo(ports[1], 'print(EJSON.stringify(db.adminCommand({setDefaultRWConcern:1,defaultWriteConcern:{w:1}})))');
      assert.equal(JSON.parse(rw.stdout).ok, 1, rw.stdout);
    }

    const result = spawnSync("powershell.exe", [
      "-NoProfile", "-File", path.join(root, "ReplSet.ps1"), "-BasePath", base,
      "-ReplicaSetName", setName, "-PrimaryPort", String(ports[0]),
      "-SecondaryPort", String(ports[1]), "-ArbiterPort", String(ports[2]),
      "-StartupTimeoutSec", "30", "-SkipServiceInstall"
    ], { encoding: "utf8", timeout: 240000, windowsHide: true });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const status = mongo(ports[0], "print(EJSON.stringify(rs.status()))");
    const members = JSON.parse(status.stdout).members;
    assert.equal(members.length, 3);
    assert.deepEqual(members.map(m => m.stateStr).sort(), ["ARBITER", "PRIMARY", "SECONDARY"]);
    assert.equal(members.find(m => m.name === `127.0.0.1:${ports[2]}`).stateStr, "ARBITER");
  } finally {
    for (const proc of processes) {
      if (proc.exitCode === null) proc.kill();
    }
    await Promise.all(processes.map(proc => proc.exitCode !== null
      ? Promise.resolve()
      : new Promise(resolve => proc.once("exit", resolve))));
    fs.rmSync(base, { recursive: true, force: true });
  }
}

test("initializes a new replica set", { timeout: 300000 }, () => exerciseSetup(false));
test("reconciles an existing set when the preferred primary is uninitialized", { timeout: 300000 }, () => exerciseSetup(true));
