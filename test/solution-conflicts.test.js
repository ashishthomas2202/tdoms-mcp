import assert from "node:assert/strict";
import test from "node:test";
import { createMcpServer } from "../src/mcp-server.js";
import { buildConflictProbeRequest, buildConflictResolution, connectionListRowToSolution, describeConflict } from "../src/solution-conflicts.js";

// The answer TD/OMS gave on a real site when a module was active on another task.
const CONFLICT = {
  messages: {
    messageFile: "OMSAPI",
    messageId: "OMQ400B",
    messageType: "E",
    messageData: "DEMO T0042     ORDENTRY  *MODULE            T0007",
    messageText: "Solution ORDENTRY, type *MODULE is already active in fix T0007 in application DEMO \nCause . . . . . :   Only one solution per application can be active at the same time."
  },
  solutionConflictDetail: [
    { sequenceNumber: 1, action: "*SKIP", txt: "Skip this object" },
    { sequenceNumber: 2, action: "*REMOVE", txt: "Remove from connection list" },
    { sequenceNumber: 3, action: "*CONNECT", txt: "Connect to the task anyway" }
  ],
  solutionAlternative: { solutionAlternativeNumber: 0, solutionAlternativeText: {} },
  solutionResponse: {
    applicationCode: "DEMO", fixNumber: "T0042", objectCode: "ORDENTRY", objectType: "*MODULE", memberCode: "", objectLibrary: "PRODLIB",
    objectClass: "0", environmentCode: "PROD", sourceProcessing: "1", versionNumber: 16, modificationNumber: 0, overrideCode: "", solutionType: "1", statusField: "*ACT"
  }
};

function conflictError(body = CONFLICT, statusCode = 400) {
  const error = new Error(`TD/OMS POST /OMS/x failed with ${statusCode}: ${JSON.stringify(body)}`);
  error.statusCode = statusCode;
  error.body = body;
  return error;
}

function harness(postHandler) {
  const calls = [];
  const store = {
    async listConnections() { return [{ id: "conn-1", username: "tester" }]; },
    async getConnection() { return { id: "conn-1", username: "tester", token: "token" }; },
    async saveToken() {},
    async updateStatus() {}
  };
  const clientFactory = () => ({
    async login() { return "token"; },
    async get() { return { applications: [{ applicationCode: "DEMO", productionEnvironment: "PROD", isProgrammer: true }] }; },
    async post(service, path, body) {
      calls.push({ service, path, body });
      return (await postHandler({ service, path, body, calls })) ?? {};
    }
  });
  const server = createMcpServer({ store, clientFactory, profile: "full" });
  const call = async (name, input = {}) => (await server._registeredTools[name].handler(input)).structuredContent;
  return { call, calls };
}

test("a connection-list row becomes the connect data Octo sends first", () => {
  const solution = connectionListRowToSolution({ applicationCode: "DEMO", fixNumber: "T0042", objectCode: "ORDENTRY", objectType: "*MODULE", objectLibrary: "PRODLIB", memberCode: "", solutionType: "1", objectClass: "0" });
  assert.deepEqual(buildConflictProbeRequest(solution), {
    interfaceLevel: "V3R0M0",
    connectProcessingOptions: { suggestAlternativeObject: "1", updateBuffer: "1", updateDb: "1" },
    connectData: { applicationCode: "DEMO", fixNumber: "T0042", objectCode: "ORDENTRY", objectType: "*MODULE", memberCode: "", objectLibrary: "PRODLIB", environmentCode: " ", solutionType: "*CHANGE", sourceProcessing: "*SAME", overrideCode: " ", statusField: "*ACT" }
  });
});

test("a conflict answer is described with its choices and the other task", () => {
  const conflict = describeConflict(CONFLICT);
  assert.equal(conflict.messageId, "OMQ400B");
  assert.equal(conflict.otherTask, "T0007");
  assert.equal(conflict.message, "Solution ORDENTRY, type *MODULE is already active in fix T0007 in application DEMO");
  assert.deepEqual(conflict.choices.map((choice) => choice.choice), [1, 2, 3]);
  assert.equal(conflict.object.version, "16.0");

  // TD/OMS listed only skip and remove on the real site; Octo then offers Connect as 3.
  const bare = describeConflict({ ...CONFLICT, solutionConflictDetail: CONFLICT.solutionConflictDetail.slice(0, 2) });
  assert.deepEqual(bare.choices.at(-1), { choice: 3, action: "*CONNECT", text: "Connect" });
});

test("choice 3 of OMQ400B forces the connect in any environment, as Octo does", () => {
  const body = buildConflictResolution(CONFLICT, { choice: 3, productionEnvironment: "PROD" });
  assert.deepEqual(body.connectProcessingOptions, { suggestAlternativeObject: "0", updateBuffer: "1", updateDb: "1", forceActiveSolution: "1" });
  assert.equal(body.connectData.environmentCode, "*ANY");
  assert.equal(body.connectData.overrideCode, " ");
  assert.equal(body.connectData.fixNumber, "T0042");

  // Choice 4 in production connects with override code 3 and no force.
  const override = buildConflictResolution(CONFLICT, { choice: 4, productionEnvironment: "PROD" });
  assert.equal(override.connectProcessingOptions.forceActiveSolution, "0");
  assert.equal(override.connectData.overrideCode, "3");

  // Choice 6 connects the alternative the target names.
  const alternative = buildConflictResolution(CONFLICT, { choice: 6, target: "DEMO/UAT/UATLIB", productionEnvironment: "PROD" });
  assert.equal(alternative.connectData.objectLibrary, "UATLIB");
  assert.equal(alternative.connectData.environmentCode, "UAT");
  assert.equal(alternative.connectData.overrideCode, "2");

  assert.throws(() => buildConflictResolution(CONFLICT, { choice: 2 }), /3 or higher/);
});

test("processing a connection list returns the conflict instead of a blank error, and the choice connects it", async () => {
  let forced = false;
  const { call, calls } = harness(({ service, path, body }) => {
    if (service === "OMQRCL" && path === "/process") throw conflictError({ messageFile: "OMSAPI", messageId: "OMQB501", messageType: "E", messageText: "" });
    if (service === "OMRDBA") {
      return { returnStatus: { status: "*NORM" }, records: [
        { connectionListCode: "TESTER", applicationCode: "DEMO", fixNumber: "T0042", objectCode: "ORDENTRY", objectType: "*MODULE", objectLibrary: "PRODLIB", memberCode: "", solutionType: "1", objectClass: "0" },
        { connectionListCode: "TESTER", applicationCode: "DEMO", fixNumber: "T0042", objectCode: "FREEPGM", objectType: "*PGM", objectLibrary: "PRODLIB", memberCode: "", solutionType: "1", objectClass: "0" }
      ] };
    }
    if (service === "OMQRSO" && path === "/connect") {
      if (body.connectData.objectCode === "FREEPGM") return { status: "*NORM" };
      if (body.connectProcessingOptions.forceActiveSolution === "1") { forced = true; return { status: "*NORM" }; }
      throw conflictError();
    }
    return { status: "*NORM" };
  });

  const processed = await call("tdoms_connection_list_process", { connectionId: "conn-1", applicationCode: "DEMO", taskNumber: "T0042", connectionListCode: "*USER", objectCode: "*ALL", confirm: true });
  assert.equal(processed.ok, false);
  assert.equal(processed.needsDecision, true);
  assert.equal(processed.processMessage, "OMQB501");
  assert.deepEqual(processed.connected, ["PRODLIB/FREEPGM *PGM"]);
  assert.equal(processed.conflicts[0].otherTask, "T0007");
  assert.match(processed.next, /Ask which choice/);
  // The list is read for the signed-in person's own connection list.
  assert.ok(calls.find((entry) => entry.service === "OMRDBA").body.listInput.fieldSelections.some((selection) => selection.field === "connectionListCode" && selection.value === "TESTER"));

  const target = { applicationCode: "DEMO", taskNumber: "T0042", objectCode: "ORDENTRY", objectType: "*MODULE" };
  const preview = await call("tdoms_solution_conflict_resolve", { ...target, choice: 3 });
  assert.equal(preview.preview, true);
  assert.equal(forced, false);
  await assert.rejects(call("tdoms_solution_conflict_resolve", { ...target, choice: 9 }), /not offered/);

  const resolved = await call("tdoms_solution_conflict_resolve", { ...target, choice: 3, confirm: true });
  assert.equal(resolved.ok, true);
  assert.equal(forced, true);
  assert.match(resolved.next, /Task T0007 still has it too/);
  // Connected entries leave the connection list, as in Octo.
  assert.equal(calls.filter((entry) => entry.service === "OMQRCL" && entry.path === "/delete").length, 2);
  await assert.rejects(call("tdoms_solution_conflict_resolve", { ...target, choice: 3, confirm: true }), /No open conflict/);
});

test("a direct connect that hits a conflict reports it as a decision", async () => {
  const { call } = harness(({ service }) => { if (service === "OMQRSO") throw conflictError(); });
  const answer = await call("tdoms_solution_connect", { applicationCode: "DEMO", taskNumber: "T0042", objectCode: "ORDENTRY", objectType: "*MODULE", objectLibrary: "PRODLIB", confirm: true });
  assert.equal(answer.needsDecision, true);
  assert.equal(answer.conflicts[0].messageId, "OMQ400B");
});

test("a 409 from transfer prepare is a prepared transfer with checks to accept", async () => {
  let executed = 0;
  const { call } = harness(({ service, path, body }) => {
    if (service === "OMQRTO" && path === "/prepare") throw conflictError({ transferNumber: "OT000123", addressDetails: [] }, 409);
    if (service === "OMQRTO" && path === "/execute") { executed += 1; return { job: { jobName: "OM000123" } }; }
    if (service === "OMRDBA" && body.listInput.table === "OMPTT") return { returnStatus: { status: "*NORM" }, records: [{ transferCode: "OT000123", sequenceNumber: 30, applicationCode: "DEMO", fixNumber: "T0042", objectCode: "ORDENTRY", objectType: "*PGM" }] };
    if (service === "OMRDBA" && body.listInput.table === "OMPTC") return { returnStatus: { status: "*NORM" }, records: [{ sequenceNumber: 30, descriptionType: "Target Version Check", authorisationCode: "2" }, { sequenceNumber: 15, descriptionType: "Pending Transfer Check", authorisationCode: "3" }] };
  });
  const prepared = await call("tdoms_transfer_prepare", { connectionId: "conn-1", action: "Copy", application: "DEMO", taskNumber: "T0042", fromEnvironment: "DEV", toEnvironment: "UAT", objects: [], targetSubEnvironments: [], confirmation: true, confirm: true });
  assert.equal(prepared.ok, true);
  assert.equal(prepared.transferNumber, "OT000123");
  assert.deepEqual(prepared.preTransferChecks.checks.map((check) => [check.check, check.canAccept]), [["Target Version Check", true]]);

  const held = await call("tdoms_transfer_execute_number", { connectionId: "conn-1", transferNumber: "OT000123", schedules: [], confirm: true });
  assert.equal(held.posted, false);
  assert.equal(executed, 0);
  const ran = await call("tdoms_transfer_execute_number", { connectionId: "conn-1", transferNumber: "OT000123", schedules: [], confirmChecks: true, confirm: true });
  assert.equal(ran.ok, true);
  assert.equal(executed, 1);
});

test("a check only a manager may accept blocks a programmer's transfer", async () => {
  let executed = 0;
  const { call } = harness(({ service, path, body }) => {
    if (service === "OMQRTO" && path === "/execute") { executed += 1; return {}; }
    if (service === "OMRDBA" && body.listInput.table === "OMPTT") return { records: [{ transferCode: "OT000124", sequenceNumber: 15, applicationCode: "DEMO", fixNumber: "T0042", objectCode: "*ALL" }] };
    if (service === "OMRDBA" && body.listInput.table === "OMPTC") return { records: [{ sequenceNumber: 15, descriptionType: "Pending Transfer Check", authorisationCode: "3" }] };
  });
  const held = await call("tdoms_transfer_execute_number", { connectionId: "conn-1", transferNumber: "OT000124", schedules: [], confirmChecks: true, confirm: true });
  assert.equal(held.posted, false);
  assert.equal(held.preTransferChecks.blocked, true);
  assert.equal(held.preTransferChecks.checks[0].acceptedBy, "a manager");
  assert.equal(executed, 0);
});

test("reads use tables the site accepts and drop filters a table does not have", async () => {
  const { call, calls } = harness(({ service, body }) => {
    if (service === "OMQRLH") return { status: "*NORM", totalRecords: 1, jobLogsHistory: [{ jobName: "OM000001", jobNumber: 7, taskNumber: "T0042" }] };
    if (service === "OMRDBA") return { returnStatus: { status: "*NORM" }, listStatus: { totalRecords: 0 }, records: [] };
  });
  const base = { connectionId: "conn-1", applicationCode: "DEMO", taskNumber: "T0042" };
  const tableOf = () => calls.at(-1).body.listInput;

  await call("tdoms_task_transfer_history", base);
  assert.equal(tableOf().table, "OMFTH");
  await call("tdoms_object_transfer_history", base);
  assert.equal(tableOf().table, "OMFTH");
  const byObject = await call("tdoms_object_transfer_history", { ...base, objectCode: "ORDENTRY" });
  assert.equal(tableOf().table, "OMXObjectTransferHistory");
  assert.deepEqual(byObject.ignoredFilters, ["taskNumber"]);
  assert.ok(!tableOf().fieldSelections.some((selection) => selection.field === "fixNumber"));
  await call("tdoms_connection_list_entries", base);
  assert.equal(tableOf().table, "OMSCLV1");
  await call("tdoms_solution_compile_overrides", { ...base, objectCode: "ORDENTRY" });
  assert.equal(tableOf().table, "OMCOB");
  await call("tdoms_label_list", { connectionId: "conn-1", objectCode: "ORDENTRY" });
  assert.equal(tableOf().table, "OMLBO");

  const log = await call("tdoms_task_log_history", base);
  assert.equal(log.jobs.length, 1);
  assert.deepEqual(calls.at(-1).body.filterRecords, { taskNumber: "T0042" });
  assert.deepEqual(calls.at(-1).body.pagingDetails, { pageNumber: 1, pageSize: 25 });

  const jobs = await call("tdoms_get_view", { connectionId: "conn-1", view: "remoteJobs", applicationCode: "DEMO", taskNumber: "T0042" });
  assert.equal(jobs.title, "Remote Job Monitor");
  assert.equal(tableOf().table, "OMXRemoteJobMonitorExtended");
  const logView = await call("tdoms_get_view", { connectionId: "conn-1", view: "logHistory", applicationCode: "DEMO", taskNumber: "T0042" });
  assert.equal(logView.widget.rows[0].cells.job, "7/OM000001");
});

test("a read TD/OMS refuses is reported as not ok", async () => {
  const { call } = harness(() => ({ returnStatus: { status: "*TERM", messages: [{ messageText: "Value 'X' is not valid for field 'table'." }] } }));
  const answer = await call("tdoms_task_objects", { connectionId: "conn-1", applicationCode: "DEMO", taskNumber: "T0042" });
  assert.equal(answer.ok, false);
  assert.match(answer.error, /not valid/);
});

test("a data area is sent to its own tool", async () => {
  const { call } = harness(() => ({}));
  await assert.rejects(call("tdoms_new_object_create", { connectionId: "conn-1", applicationCode: "DEMO", task: "T0042", environmentCode: "DEV", newObject: "SWITCH", newObjectLibrary: "DEVLIB", newObjectType: "*DTAARA", newAttribute: "CHAR", confirm: true }), /tdoms_data_area_create/);
});
