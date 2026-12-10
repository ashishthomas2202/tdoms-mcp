// Solution conflicts. TD/OMS answers 400 when an object cannot simply be
// connected to a task, for example when another task already has it active
// (OMQ400B). The answer carries the choices the person has; Octo shows them in
// its Solution Conflict wizard and then posts a second connect request built
// from the chosen number. The request shapes here follow that wizard.

import { INTERFACE_LEVEL } from "./solution-requests.js";

const SOLUTION_TYPE_NAMES = { 1: "*CHANGE", 3: "*COMPILE", 9: "*TERMINATE" };

/** Connect data for one connection-list row (OMSCLV1), as Octo converts it. */
export function connectionListRowToSolution(row = {}) {
  const base = { applicationCode: row.applicationCode, fixNumber: row.fixNumber ?? row.taskNumber };
  const identity = isIfs(row)
    ? { iFSDirectoryCode: row.iFSDirectoryCode, iFSObjectCode: row.iFSObjectCode }
    : { objectCode: row.objectCode, objectType: row.objectType, memberCode: row.memberCode ?? "" };
  return {
    ...base,
    ...identity,
    objectLibrary: row.objectLibrary,
    environmentCode: " ",
    solutionType: SOLUTION_TYPE_NAMES[String(row.solutionType ?? "").trim()] || "*SAME",
    sourceProcessing: "*SAME",
    overrideCode: " ",
    statusField: "*ACT",
    objectClass: row.objectClass
  };
}

/**
 * The first connect request. It connects the object when nothing is in the
 * way; otherwise TD/OMS answers 400 with the conflict and its choices.
 */
export function buildConflictProbeRequest(solution) {
  return {
    interfaceLevel: INTERFACE_LEVEL,
    connectProcessingOptions: { suggestAlternativeObject: "1", updateBuffer: "1", updateDb: "1" },
    connectData: connectData(solution)
  };
}

/** True when a 400 answer from OMQRSO/connect describes a solution conflict. */
export function isSolutionConflict(body) {
  return Boolean(body && typeof body === "object" && (Array.isArray(body.solutionConflictDetail) || body.solutionResponse));
}

/** A conflict answer as plain data an agent or a screen can show. */
export function describeConflict(body = {}) {
  const message = body.messages || {};
  const solution = body.solutionResponse || {};
  const choices = (body.solutionConflictDetail || []).map((entry, index) => ({
    choice: Number(entry.sequenceNumber) || index + 1,
    action: text(entry.action),
    text: text(entry.txt)
  }));
  if (!choices.some((choice) => choice.choice >= 3)) {
    // Octo offers "Connect" as choice 3 when TD/OMS lists none.
    choices.push({ choice: 3, action: "*CONNECT", text: "Connect" });
  }
  const alternative = body.solutionAlternative || {};
  const lines = Number(alternative.solutionAlternativeNumber) ? toList(alternative.solutionAlternativeText) : [];
  return {
    object: {
      applicationCode: text(solution.applicationCode),
      taskNumber: text(solution.fixNumber),
      objectCode: text(solution.objectCode),
      objectType: text(solution.objectType),
      memberCode: text(solution.memberCode),
      objectLibrary: text(solution.objectLibrary),
      environmentCode: text(solution.environmentCode),
      version: [solution.versionNumber, solution.modificationNumber].filter((part) => part !== undefined && part !== null).join(".")
    },
    messageId: text(message.messageId),
    message: headline(message.messageText),
    detail: text(message.messageText),
    otherTask: otherTask(message),
    choices,
    targets: lines.map(alternativeTarget).filter(Boolean)
  };
}

/**
 * The second connect request for a chosen number (3 and up). Choices 1 and 2
 * are skip and remove, which post no connect.
 */
export function buildConflictResolution(body, { choice, target = "", productionEnvironment } = {}) {
  const solution = body?.solutionResponse || {};
  const messageId = text(body?.messages?.messageId);
  const number = Number(choice);
  if (!Number.isInteger(number) || number < 3) {
    throw new Error("A connect choice is 3 or higher. 1 skips the object and 2 removes it from the connection list.");
  }
  const data = connectData(solution);
  const options = { suggestAlternativeObject: "0" };
  const force = (value) => Object.assign(options, { updateBuffer: "1", updateDb: "1", forceActiveSolution: value });
  const parts = String(target || "").split("/");
  const inProduction = same(productionEnvironment, solution.environmentCode);

  if (["OMQ4023", "OMQ4043"].includes(messageId)) {
    if (number === 3) force("1");
    else if (number === 4) {
      force("1");
      data.environmentCode = "*ANY";
      data.objectLibrary = parts[2];
    }
  } else if (["OMQ400B", "OMQ404B"].includes(messageId)) {
    if (number === 3) {
      force("1");
      data.overrideCode = " ";
      data.environmentCode = "*ANY";
    } else if (number === 5 || number === 6 || (!inProduction && number === 4)) {
      force("1");
      data.objectLibrary = parts[2];
      if (number === 6 || (!inProduction && number === 5)) {
        data.overrideCode = "2";
        data.environmentCode = parts[1];
      } else {
        data.overrideCode = " ";
        data.environmentCode = "*ANY";
      }
    }
    if (number === 4 && inProduction) {
      force("0");
      data.overrideCode = "3";
      data.environmentCode = "*ANY";
    }
  } else if (["OMQ400C", "OMQ404C"].includes(messageId)) {
    if ([3, 4, 5].includes(number)) {
      force("1");
      if (number === 4) data.overrideCode = "2";
      else if (number === 3) {
        data.overrideCode = " ";
        data.environmentCode = "*ANY";
      } else {
        options.forceActiveSolution = "0";
        data.overrideCode = "3";
        data.environmentCode = "*ANY";
      }
    }
  } else if (["OMQ4005", "OMQ4035"].includes(messageId)) {
    if (number === 3) {
      force("1");
      options.newObject = "1";
    }
  } else {
    force("1");
  }

  if (!options.updateDb) {
    throw new Error(`Choice ${number} is not one TD/OMS offers for ${messageId || "this conflict"}.`);
  }
  if ((data.objectLibrary === undefined || data.environmentCode === undefined) && parts.length < 3) {
    throw new Error(`Choice ${number} needs a target. Pass one of the targets the conflict lists.`);
  }
  return { interfaceLevel: INTERFACE_LEVEL, connectProcessingOptions: options, connectData: data };
}

/** What a connect choice will do, in words for the person. */
export function describeChoice(body, choice) {
  const number = Number(choice);
  const listed = describeConflict(body).choices.find((entry) => entry.choice === number);
  if (number === 1) return "Skip this object (nothing changes).";
  if (number === 2) return "Remove this object from the connection list.";
  return listed?.text || `Connect (choice ${number}).`;
}

/** Key a conflict is remembered under between the first answer and the choice. */
export function conflictKey(fields = {}) {
  return ["applicationCode", "taskNumber", "objectCode", "objectType", "memberCode"]
    .map((field) => text(field === "taskNumber" ? fields.taskNumber ?? fields.fixNumber : fields[field]).toUpperCase())
    .join("|");
}

function connectData(solution = {}) {
  const identity = isIfs(solution)
    ? { iFSDirectoryCode: solution.iFSDirectoryCode, iFSObjectCode: solution.iFSObjectCode }
    : { objectCode: solution.objectCode, objectType: solution.objectType, memberCode: solution.memberCode ?? "" };
  return {
    applicationCode: solution.applicationCode,
    fixNumber: solution.fixNumber ?? solution.taskNumber,
    ...identity,
    objectLibrary: solution.objectLibrary,
    environmentCode: solution.environmentCode,
    solutionType: solution.solutionType,
    sourceProcessing: solution.sourceProcessing,
    overrideCode: solution.overrideCode,
    statusField: solution.statusField
  };
}

// Octo reads the alternative line by column: 12-17, 32-41 and 22-32.
function alternativeTarget(line) {
  const value = String(line ?? "");
  const target = [value.substring(12, 17), value.substring(32, 41), value.substring(22, 32)].map((part) => part.trim()).join("/");
  return target === "//" ? "" : target;
}

// messageData of OMQ400B ends with the task that has the object active.
function otherTask(message) {
  const found = /already active in fix\s+(\S+)/i.exec(text(message.messageText));
  return found ? found[1] : "";
}

function headline(value) {
  return text(value).split(/\r?\n/)[0].replace(/\s+/g, " ").trim();
}

function toList(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") return Object.values(value);
  return value ? [value] : [];
}

function isIfs(row) {
  return String(row?.objectClass ?? "").trim().toUpperCase() === "B";
}

function same(left, right) {
  return text(left).toUpperCase() === text(right).toUpperCase() && text(left) !== "";
}

function text(value) {
  return String(value ?? "").trim();
}
