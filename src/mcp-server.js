import crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createRequire } from "node:module";
import { registerExtraTools } from "./extra-tools.js";
import { readOctoSession } from "./octo-session.js";
import { TOOL_GROUPS, groupForTool, parseGroups } from "./tool-groups.js";
import { annotationsFor, isReadOnlyTool } from "./tool-annotations.js";
import { readWorkingContext } from "./working-context.js";
import { CAPABILITIES, CAPABILITY_IDS, OPTION_SETS, getCapability } from "./capability-registry.js";
import { ConnectionStore } from "./connection-store.js";
import { TdomsClient, summarizeSystemInfo } from "./tdoms-client.js";
import {
  SOLUTION_TABLE,
  SOLUTION_SELECTOR_FIELDS,
  SOLUTION_ACTION_DATA_KEYS,
  CONNECT_FIELDS,
  assertConnectFields,
  buildConnectRequest,
  buildMultiChangeRequest,
  buildMultiDisconnectRequest,
  buildMultiLockRequest,
  buildMultiMoveRequest,
  buildMultiUnlockRequest,
  isTruthyFlag,
  selectSolutions
} from "./solution-requests.js";
import {
  LINK_TABLE,
  LINK_TICKET_FIELDS,
  UNLINK_TICKET_FIELDS,
  TICKET_FIELD_ALIASES,
  assertTicketFields,
  buildLinkTicketBody,
  buildUnlinkTicketBody,
  findExistingLink,
  normalizeTicketFields,
  resolveTicketRequest
} from "./ticket-links.js";

import {
  buildConflictProbeRequest,
  buildConflictResolution,
  conflictKey,
  connectionListRowToSolution,
  describeChoice,
  describeConflict,
  isSolutionConflict
} from "./solution-conflicts.js";

// Tables whose task column is taskNumber instead of fixNumber.
const TASK_FIELD_BY_TABLE = { [LINK_TABLE]: "taskNumber" };
// Table names the site's OMRDBA accepts (the Octo client reads the same ones).
const CONNECTION_LIST_TABLE = "OMSCLV1";
const TASK_TRANSFER_TABLE = "OMFTH";
const OBJECT_TRANSFER_TABLE = "OMXObjectTransferHistory";
const COMPILE_OVERRIDE_TABLE = "OMCOB";
const LABEL_LINK_TABLE = "OMLBO";
// Columns a table does not have. A filter on one makes TD/OMS refuse the whole
// read (OMQF200), so it is left out and the answer says so.
const MISSING_FIELDS_BY_TABLE = {
  [OBJECT_TRANSFER_TABLE]: ["taskNumber", "objectLibrary"],
  [COMPILE_OVERRIDE_TABLE]: ["taskNumber"],
  [LABEL_LINK_TABLE]: ["applicationCode", "taskNumber", "objectLibrary"],
  OMLAB: ["applicationCode", "taskNumber", "objectCode", "objectType", "objectLibrary", "memberCode"],
  // Labels are put on objects, never on a task.
  OMXLabel: ["applicationCode", "taskNumber", "objectCode", "objectType", "objectLibrary", "memberCode"],
  OMXComment: ["applicationCode", "taskNumber", "objectCode", "objectType", "objectLibrary", "memberCode"],
  OMXCommentLink: ["objectLibrary"]
};
const TICKET_WORKFLOWS = new Set(["link-issue-to-task", "link-task-to-issue", "unlink-task-from-issue"]);
const SOLUTION_WORKFLOWS = new Set(["disconnect-solutions", "move-solutions", "change-solution-type"]);

function taskFieldFor(table) {
  return TASK_FIELD_BY_TABLE[table] || "fixNumber";
}

const PACKAGE_VERSION = createRequire(import.meta.url)("../package.json").version;

const INSTRUCTIONS = [
  "TD/OMS MCP connects agents to locally configured TD/OMS REST profiles.",
  "Call tdoms_get_current_context first; it selects the active connection, derives the programmer identity, and returns the saved defaults.",
  "Save the application and task being worked on with tdoms_set_working_context so later calls can omit them.",
  "Tools are organised in groups. Call tdoms_list_tool_groups to see them, tdoms_describe_tools to read the tools and schemas of one group, and tdoms_run_tool to call any tool that is not loaded directly.",
  "Use tdoms_get_view for app-ready views (Kanban, work management, analytics, dependency graph); read its summary to the user.",
  "Use tdoms_discover_options before choosing site-specific TD/OMS values, then plan and execute mutations through the workflow tools.",
  "Never ask the user to paste credentials into agent chat; credentials are saved through the localhost UI, `tdoms-mcp login`, or the Octo sign-in import.",
  "Tools that create, save, queue, release, process, or delete require confirm: true."
].join(" ");

const fieldSelectionSchema = z.object({
  field: z.string().optional().describe("Normalized TD/OMS field name, such as applicationCode or fixNumber."),
  value: z.string().optional().describe("Comparison value."),
  operator: z.enum([
    "IN",
    "NOTIN",
    "BETWEEN",
    "NOTBETWEEN",
    "REGEX",
    "EQ",
    "LT",
    "GT",
    "LE",
    "GE",
    "NE",
    "STARTSWITH",
    "ENDSWITH",
    "CONTAINS",
    "NOTSTARTSWITH",
    "NOTENDSWITH",
    "NOTCONTAINS",
    "AND",
    "OR"
  ]).default("IN"),
  group: z.number().optional(),
  parentGroup: z.number().optional(),
  ignoreCase: z.boolean().optional()
});

const sortFieldSchema = z.object({
  fieldName: z.string(),
  sortBy: z.enum(["ASC", "DESC"]).default("ASC")
});

const sourceObjectSchema = {
  applicationCode: z.string().optional().describe("TD/OMS application code. Required when reading source connected to a task."),
  taskNumber: z.string().optional().describe("TD/OMS task/fix number. Required when reading source connected to a task."),
  path: z.string().optional().describe("Optional IFS path for IFS source."),
  objectCode: z.string().optional().describe("Object or source file code, such as QRPGLESRC."),
  objectType: z.string().optional().describe("Object type, such as *PGM, *FILE, *MODULE, or *SRVPGM."),
  objectLibrary: z.string().optional().describe("Object/source library."),
  memberCode: z.string().optional().describe("Member/detail name. Use *NONE when there is no member."),
  pageNumber: z.number().int().min(0).default(1).describe("Use 0 to fetch metadata without source.")
};

const buildObjectSchema = {
  applicationCode: z.string().describe("TD/OMS application code."),
  taskNumber: z.string().describe("TD/OMS task/fix number."),
  objectCode: z.string().optional().describe("Object code. Leave blank to operate on the whole task."),
  objectType: z.string().optional().describe("Object type, such as *PGM, *FILE, *MODULE, or *SRVPGM."),
  objectLibrary: z.string().optional().describe("Object library."),
  detail: z.string().optional().describe("Detail/member, if any.")
};

export function createMcpServer({
  store = new ConnectionStore(),
  clientFactory = (connection) => new TdomsClient(connection),
  profile = process.env.TDOMS_MCP_PROFILE || "core",
  groups = process.env.TDOMS_MCP_GROUPS,
  clock = () => Date.now(),
  workflowPlans = new Map(),
  octo = {}
} = {}) {
  const normalizedProfile = normalizeProfile(profile);
  const loadedGroups = normalizedProfile === "full" ? parseGroups("all") : parseGroups(groups);
  ensureOctoRefresh(store, octo);
  const catalog = buildCatalog({ store, clientFactory, clock, workflowPlans, octo, profile: normalizedProfile });
  const server = new McpServer({ name: "tdoms-mcp", version: PACKAGE_VERSION }, { instructions: INSTRUCTIONS });
  const run = (definition, input) => runCatalogTool(store, definition, input);

  registerCatalogTools(server, { catalog, loadedGroups, run });
  for (const definition of catalog.values()) {
    if (loadedGroups.includes(definition.group)) {
      server.registerTool(definition.name, definition.config, (input, extra) => run(definition, input, extra));
    }
  }
  return server;
}

// Tool counts per group, for the setup page and other callers that only need the
// shape of the catalog. No connection is opened.
let groupSummaryCache;
export function toolGroupSummary() {
  if (!groupSummaryCache) {
    const catalog = buildCatalog({ store: {}, clientFactory: () => undefined, clock: () => Date.now(), workflowPlans: new Map(), octo: {}, profile: "full" });
    groupSummaryCache = TOOL_GROUPS.map((entry) => ({
      ...entry,
      toolCount: [...catalog.values()].filter((definition) => definition.group === entry.id).length + (entry.id === "core" ? CATALOG_TOOL_COUNT : 0)
    }));
  }
  return groupSummaryCache;
}

// Registers every tool on a private server so each definition (schema, handler,
// group) is captured once. createMcpServer then exposes only the loaded groups.
function buildCatalog({ store, clientFactory, clock, workflowPlans, octo, profile }) {
  const server = new McpServer({ name: "tdoms-mcp-catalog", version: PACKAGE_VERSION });
  const catalog = new Map();
  const register = server.registerTool.bind(server);
  server.registerTool = (name, config, handler) => {
    const group = groupForTool(name);
    if (!group) throw new Error(`Tool ${name} is not assigned to a tool group.`);
    const inputSchema = { ...(config.inputSchema || {}) };
    if (inputSchema.connectionId && !acceptsUndefined(inputSchema.connectionId)) {
      inputSchema.connectionId = inputSchema.connectionId.optional().describe("Saved connection id. Omit to use the active connection.");
    }
    const defaultable = ["applicationCode", "taskNumber"].filter((field) => inputSchema[field] && !acceptsUndefined(inputSchema[field]));
    for (const field of defaultable) {
      const label = field === "applicationCode" ? "TD/OMS application code" : "TD/OMS task number";
      inputSchema[field] = inputSchema[field].optional().describe(`${label}. Omit to use the working context default.`);
    }
    const annotations = annotationsFor(name);
    catalog.set(name, { name, group, config: { ...config, inputSchema, annotations }, defaultable, handler });
    return register(name, { ...config, annotations }, handler);
  };
  const normalizedProfile = profile;

  server.registerTool(
    "tdoms_list_connections",
    {
      description: "List locally saved TD/OMS connection profiles without returning secrets.",
      inputSchema: {}
    },
    async () => {
      const connections = await store.listConnections();
      return result({ connections });
    }
  );

  registerAgentTools(server, { store, clientFactory, workflowPlans, clock, profile: normalizedProfile });

  server.registerTool(
    "tdoms_call_api",
    {
      description: "Call a documented TD/OMS REST endpoint directly. Requires confirm: true because most TD/OMS APIs are POST and may mutate state.",
      inputSchema: {
        connectionId: z.string(),
        service: z.string().describe("TD/OMS service code, such as OMQRTA, OMQRTO, OMQRSO, OMQRSF, OMQROB, or OMRRQS."),
        path: z.string().describe("Endpoint path, such as /change, /select, /list, or /progress."),
        body: z.record(z.string(), z.unknown()).default({}),
        confirm: z.boolean().describe("Must be true to call a generic TD/OMS endpoint.")
      }
    },
    async (input) => {
      requireConfirmation(input.confirm, `call TD/OMS ${input.service}${input.path}`);
      const response = await tdomsPost(store, input.connectionId, input.service, input.path, input.body, clientFactory);
      return result({ ok: true, response });
    }
  );

  server.registerTool(
    "tdoms_login_connection",
    {
      description: "Login to a saved TD/OMS connection using locally stored credentials, save the JWT, and probe OMSINFO/system.",
      inputSchema: {
        connectionId: z.string().describe("Saved TD/OMS connection id from tdoms_list_connections.")
      }
    },
    async ({ connectionId }) => {
      const { connection, client, token } = await loginAndSave(store, connectionId, clientFactory);
      const systemInfo = await client.getSystemInfo(token);
      await store.updateStatus(connection.id, {
        lastStatus: "system-probe-ok",
        lastSystemProbeAt: new Date().toISOString()
      });

      return result({
        ok: true,
        connection: await store.getConnection(connection.id),
        system: summarizeSystemInfo(systemInfo)
      });
    }
  );

  server.registerTool(
    "tdoms_get_system_info",
    {
      description: "Fetch TD/OMS OMSINFO/system for a saved connection. Automatically logs in again if needed.",
      inputSchema: {
        connectionId: z.string().describe("Saved TD/OMS connection id from tdoms_list_connections."),
        applications: z.string().optional().describe("Optional comma-separated application codes to load.")
      }
    },
    async ({ connectionId, applications }) => {
      const suffix = applications ? `/system?applications=${encodeURIComponent(applications)}` : "/system";
      const systemInfo = await tdomsGet(store, connectionId, "OMSINFO", suffix, clientFactory);
      await store.updateStatus(connectionId, {
        lastStatus: "system-probe-ok",
        lastSystemProbeAt: new Date().toISOString()
      });

      return result({
        ok: true,
        system: summarizeSystemInfo(systemInfo),
        raw: systemInfo
      });
    }
  );

  server.registerTool(
    "tdoms_query_database",
    {
      description: "Read TD/OMS table data through OMRDBA/get. Use for discovery when a specific higher-level tool is not enough.",
      inputSchema: {
        connectionId: z.string(),
        table: z.string().describe("TD/OMS table or view name, such as OMXFix."),
        returnFields: z.array(z.string()).optional().describe("Normalized field names to return. Leave empty for all fields."),
        fieldSelections: z.array(fieldSelectionSchema).optional(),
        whereClause: z.string().optional(),
        sortFields: z.array(sortFieldSchema).optional(),
        pageNumber: z.number().int().min(1).default(1),
        recordsPerPage: z.number().int().min(1).max(50).default(25),
        returnTotalRecords: z.boolean().default(true),
        distinct: z.boolean().optional(),
        schemaOverride: z.string().optional()
      }
    },
    async (input) => {
      const response = await queryDatabase(store, input.connectionId, {
        table: input.table,
        returnFields: input.returnFields,
        fieldSelections: input.fieldSelections,
        whereClause: input.whereClause,
        sortFields: input.sortFields,
        pageNumber: input.pageNumber,
        recordsPerPage: input.recordsPerPage,
        returnTotalRecords: input.returnTotalRecords,
        distinct: input.distinct,
        schemaOverride: input.schemaOverride
      }, clientFactory);
      return result({ ok: true, response });
    }
  );

  server.registerTool(
    "tdoms_search_tasks",
    {
      description: "Search TD/OMS tasks/fixes using the OMRDBA OMXFix table.",
      inputSchema: {
        connectionId: z.string(),
        applicationCode: z.string().optional(),
        taskNumber: z.string().optional().describe("Task/fix number."),
        programmer: z.string().optional(),
        status: z.string().optional().describe("TD/OMS fix status, if known."),
        text: z.string().optional().describe("Text to search in the short task description."),
        pageNumber: z.number().int().min(1).default(1),
        recordsPerPage: z.number().int().min(1).max(50).default(25)
      }
    },
    async (input) => {
      const fieldSelections = compactArray([
        input.applicationCode && { field: "applicationCode", value: input.applicationCode, operator: "EQ" },
        input.taskNumber && { field: "fixNumber", value: input.taskNumber, operator: "EQ" },
        input.programmer && { field: "programmer", value: input.programmer, operator: "EQ" },
        input.status && { field: "fixStatus", value: input.status, operator: "EQ" },
        input.text && { field: "shortFixDescription", value: input.text, operator: "CONTAINS", ignoreCase: true }
      ]);

      const response = await queryDatabase(store, input.connectionId, {
        table: "OMXFix",
        returnFields: [
          "applicationCode",
          "fixNumber",
          "shortFixDescription",
          "programmer",
          "fixStatus",
          "release",
          "pathCode",
          "expectedStartDate",
          "expectedCompletionDate"
        ],
        fieldSelections,
        sortFields: [
          { fieldName: "applicationCode", sortBy: "ASC" },
          { fieldName: "fixNumber", sortBy: "DESC" }
        ],
        pageNumber: input.pageNumber ?? 1,
        recordsPerPage: input.recordsPerPage ?? 25,
        returnTotalRecords: true
      }, clientFactory);

      return result({ ok: true, response });
    }
  );

  server.registerTool(
    "tdoms_get_task",
    {
      description: "Fetch one TD/OMS task/fix from OMXFix by applicationCode and taskNumber.",
      inputSchema: {
        connectionId: z.string(),
        applicationCode: z.string(),
        taskNumber: z.string()
      }
    },
    async ({ connectionId, applicationCode, taskNumber }) => {
      const response = await queryDatabase(store, connectionId, {
        table: "OMXFix",
        fieldSelections: [
          { field: "applicationCode", value: applicationCode, operator: "EQ" },
          { field: "fixNumber", value: taskNumber, operator: "EQ" }
        ],
        pageNumber: 1,
        recordsPerPage: 1,
        returnTotalRecords: true
      }, clientFactory);
      return result({ ok: true, response });
    }
  );

  server.registerTool(
    "tdoms_create_task",
    {
      description: "Create a TD/OMS task/fix through OMQRTA/add. Requires confirm: true.",
      inputSchema: {
        connectionId: z.string(),
        applicationCode: z.string().max(5),
        shortDescription: z.string().max(50),
        longDescription: z.string().optional(),
        programmer: z.string().optional().describe("Defaults to *CURRENT."),
        release: z.enum(["*SAME", "*CURRENT"]).default("*SAME"),
        priorityNumeric: z.enum(["*SAME", "*DFT"]).default("*SAME"),
        pathCode: z.enum(["*SAME", "*DFT"]).default("*SAME"),
        sendMessageToProgrammer: z.boolean().default(true),
        confirm: z.boolean().describe("Must be true to create a task.")
      }
    },
    async (input) => {
      requireConfirmation(input.confirm, "create TD/OMS task");
      const body = compact({
        interfaceLevel: "V3R0M0",
        addProcessingOptions: {
          sendMessageToProgrammer: input.sendMessageToProgrammer ? "1" : "0",
          updateDb: "1",
          updateBuffer: "1"
        },
        addData: {
          applicationCode: input.applicationCode,
          fixNumber: "*GEN",
          release: input.release,
          priorityNumeric: input.priorityNumeric,
          programmer: input.programmer || "*CURRENT",
          shortFixDescription: input.shortDescription,
          longDescription: input.longDescription,
          pathCode: input.pathCode
        }
      });
      const response = await tdomsPost(store, input.connectionId, "OMQRTA", "/add", body, clientFactory);
      return result({ ok: true, response });
    }
  );

  registerActionTool(server, {
    name: "tdoms_task_action",
    description: "Run TD/OMS task lifecycle actions through OMQRTA, including change, status, complete, copy, delete, ratify, and link/unlink request or ticket. Requires confirm: true.",
    service: "OMQRTA",
    actions: ["/change", "/complete", "/link/request", "/unlink/request", "/copy", "/delete", "/ratify", "/status", "/link/ticket", "/unlink/ticket"],
    store,
    clientFactory,
    confirm: true,
    validateBody: normalizeTicketActionBody
  });

  registerActionTool(server, {
    name: "tdoms_request_action",
    description: "Run TD/OMS request lifecycle actions through OMRRQS, including add, change, connect, disconnect, status, complete, ratify, rename, copy, and delete. Requires confirm: true.",
    service: "OMQRRE",
    actions: ["/add", "/change", "/connect", "/delete", "/complete", "/disconnect", "/ratify", "/rename", "/status", "/copy"],
    store,
    clientFactory,
    confirm: true
  });

  server.registerTool(
    "tdoms_read_source",
    {
      description: "Read source/member text through OMRSRC/object/get. Returns base64 and a best-effort UTF-8 decode.",
      inputSchema: {
        connectionId: z.string(),
        ...sourceObjectSchema
      }
    },
    async (input) => {
      const response = await tdomsPost(store, input.connectionId, "OMRSRC", "/object/get", compact({
        applicationCode: input.applicationCode,
        taskNumber: input.taskNumber,
        path: input.path,
        objectCode: input.objectCode,
        objectType: input.objectType,
        objectLibrary: input.objectLibrary,
        memberCode: input.memberCode,
        pageNumber: input.pageNumber
      }), clientFactory);
      return result({
        ok: true,
        response,
        sourceTextUtf8: decodeBase64Text(response?.sourceCode),
        sourceCodeBase64: response?.sourceCode
      });
    }
  );

  server.registerTool(
    "tdoms_read_source_all",
    {
      description: "Read all pages of a TD/OMS source/member through OMRSRC/object/get and return decoded text plus save metadata. Use this before editing large source so agents do not have to manually page base64 payloads.",
      inputSchema: {
        connectionId: z.string(),
        ...sourceObjectSchema
      }
    },
    async (input) => {
      const read = await readAllSourcePages(store, input.connectionId, input, clientFactory);
      return result({ ok: true, ...read });
    }
  );

  server.registerTool(
    "tdoms_save_source",
    {
      description: "Save source through OMRSRC/object/save. Pass lastChangeDate from tdoms_read_source. Requires confirm: true.",
      inputSchema: {
        connectionId: z.string(),
        ...sourceObjectSchema,
        sourceText: z.string().optional().describe("Plain source text to encode as base64."),
        sourceCodeBase64: z.string().optional().describe("Already encoded sourceCode value."),
        ccsid: z.number().int().optional(),
        numberOfPages: z.number().int().min(1).default(1),
        lastChangeDate: z.string().describe("lastChangeDate returned by tdoms_read_source."),
        forceSave: z.boolean().default(false),
        confirm: z.boolean().describe("Must be true to save source.")
      }
    },
    async (input) => {
      requireConfirmation(input.confirm, "save TD/OMS source");
      if (input.sourceText === undefined && input.sourceCodeBase64 === undefined) {
        throw new Error("Provide either sourceText or sourceCodeBase64.");
      }

      const sourceCode = input.sourceCodeBase64 ?? Buffer.from(input.sourceText, "utf8").toString("base64");
      const response = await tdomsPost(store, input.connectionId, "OMRSRC", "/object/save", compact({
        applicationCode: input.applicationCode,
        taskNumber: input.taskNumber,
        path: input.path,
        objectCode: input.objectCode,
        objectType: input.objectType,
        objectLibrary: input.objectLibrary,
        memberCode: input.memberCode,
        pageNumber: input.pageNumber,
        numberOfPages: input.numberOfPages,
        sourceCode,
        ccsid: input.ccsid,
        lastChangeDate: input.lastChangeDate,
        forceSave: input.forceSave
      }), clientFactory);
      return result({ ok: true, response });
    }
  );

  server.registerTool(
    "tdoms_save_source_all",
    {
      description: "Save complete plain source text through OMRSRC/object/save, chunking into pages automatically. Pass lastChangeDate from tdoms_read_source_all. Requires confirm: true.",
      inputSchema: {
        connectionId: z.string(),
        ...sourceObjectSchema,
        sourceText: z.string().describe("Complete plain source text to save."),
        ccsid: z.number().int().optional(),
        lastChangeDate: z.string().describe("lastChangeDate returned by tdoms_read_source_all or tdoms_read_source."),
        forceSave: z.boolean().default(false),
        maxPageBytes: z.number().int().min(1000).max(48000).default(48000).describe("Maximum UTF-8 bytes per saved page. Default stays below OMRSRC sourceCode limits."),
        confirm: z.boolean().describe("Must be true to save source.")
      }
    },
    async (input) => {
      requireConfirmation(input.confirm, "save complete TD/OMS source");
      const save = await saveAllSourcePages(store, input.connectionId, input, clientFactory);
      return result({ ok: true, ...save });
    }
  );

  server.registerTool(
    "tdoms_patch_source_literal",
    {
      description: "Read a complete TD/OMS source member, perform a literal text replacement, and save it back with optimistic lastChangeDate checking. Requires confirm: true.",
      inputSchema: {
        connectionId: z.string(),
        ...sourceObjectSchema,
        searchText: z.string().describe("Exact text to replace in the decoded source."),
        replacementText: z.string().describe("Replacement text."),
        occurrence: z.number().int().min(1).default(1).describe("Which occurrence to replace when replaceAll is false."),
        replaceAll: z.boolean().default(false),
        forceSave: z.boolean().default(false),
        confirm: z.boolean().describe("Must be true to patch source.")
      }
    },
    async (input) => {
      requireConfirmation(input.confirm, "patch TD/OMS source");
      const read = await readAllSourcePages(store, input.connectionId, input, clientFactory);
      if (read.canEdit === false && !input.forceSave) {
        throw new Error("TD/OMS reports canEdit:false. Refusing to save unless forceSave:true is explicitly set.");
      }
      const patch = replaceLiteral(read.sourceTextUtf8, input.searchText, input.replacementText, {
        occurrence: input.occurrence,
        replaceAll: input.replaceAll
      });
      const save = await saveAllSourcePages(store, input.connectionId, {
        ...input,
        sourceText: patch.text,
        ccsid: read.ccsid,
        lastChangeDate: read.lastChangeDate,
        forceSave: input.forceSave
      }, clientFactory);
      return result({
        ok: true,
        replacements: patch.replacements,
        beforeLength: read.sourceTextUtf8.length,
        afterLength: patch.text.length,
        read: {
          numberOfPages: read.numberOfPages,
          lastChangeDate: read.lastChangeDate,
          ccsid: read.ccsid,
          canEdit: read.canEdit
        },
        save
      });
    }
  );

  server.registerTool(
    "tdoms_connection_list_add",
    {
      description: "Add an object/member to a TD/OMS connection list through OMQRCL/add. Requires confirm: true.",
      inputSchema: {
        connectionId: z.string(),
        applicationCode: z.string(),
        connectionListCode: z.string().default("*USER"),
        taskNumber: z.string().describe("Task/fix number."),
        objectCode: z.string(),
        objectLibrary: z.string(),
        objectType: z.string(),
        memberCode: z.string().default("*NONE"),
        ifsObject: z.string().default("*OBJC"),
        solutionType: z.enum(["*CHANGE", "*COMPILE", "*TERMINATE"]).default("*CHANGE"),
        connectWithRules: z.boolean().default(false),
        applicationRelation: z.boolean().default(false),
        confirm: z.boolean().describe("Must be true to add to a connection list.")
      }
    },
    async (input) => {
      requireConfirmation(input.confirm, "add TD/OMS connection-list entry");
      const response = await tdomsPost(store, input.connectionId, "OMQRCL", "/add", {
        addProcessingOption: {
          connectWithRules: input.connectWithRules ? "1" : "0",
          applicationRelation: input.applicationRelation ? "1" : "0"
        },
        addData: {
          applicationCode: input.applicationCode,
          connectionListCode: input.connectionListCode,
          taskNumber: input.taskNumber,
          objectCode: input.objectCode,
          objectLibrary: input.objectLibrary,
          objectType: input.objectType,
          memberCode: input.memberCode,
          ifsObject: input.ifsObject,
          solutionType: input.solutionType
        }
      }, clientFactory);
      return result({ ok: true, response });
    }
  );

  server.registerTool(
    "tdoms_connection_list_process",
    {
      description: "Process/connect entries from a TD/OMS connection list through OMQRCL/process. Requires confirm: true.",
      inputSchema: {
        connectionId: z.string(),
        applicationCode: z.string(),
        connectionListCode: z.string().default("*USER"),
        taskNumber: z.string().describe("Task/fix number."),
        objectCode: z.string().default("*ALL"),
        objectLibrary: z.string().optional(),
        objectType: z.string().optional(),
        memberCode: z.string().default("*NONE"),
        ifsObject: z.string().default("*OBJC"),
        promptOnConflicts: z.boolean().default(false),
        forced: z.boolean().default(false),
        confirm: z.boolean().describe("Must be true to process a connection list.")
      }
    },
    async (input) => {
      requireConfirmation(input.confirm, "process TD/OMS connection list");
      let response;
      try {
        response = await tdomsPost(store, input.connectionId, "OMQRCL", "/process", compact({
          processProcessingOption: {
            promptOnConflicts: input.promptOnConflicts ? "1" : "0",
            forced: input.forced ? "1" : "0"
          },
          processData: {
            applicationCode: input.applicationCode,
            connectionListCode: input.connectionListCode,
            taskNumber: input.taskNumber,
            objectCode: input.objectCode,
            objectLibrary: input.objectLibrary,
            objectType: input.objectType,
            memberCode: input.memberCode,
            ifsObject: input.ifsObject
          }
        }), clientFactory);
      } catch (error) {
        // TD/OMS answers 400 (OMQB501 or OMQB504, no text) when an entry cannot
        // simply be connected. Octo then connects the entries one by one and
        // shows the conflicts; do the same and hand the choices back.
        if (error?.statusCode !== 400) throw error;
        const outcome = await connectFromConnectionList({ store, clientFactory, connectionId: input.connectionId, input });
        if (!outcome) throw error;
        return result({ processMessage: error.body?.messageId, ...outcome });
      }
      return result({ ok: true, response });
    }
  );

  server.registerTool(
    "tdoms_compile_queue_add",
    {
      description: "Queue one object or a whole task for compile through OMQRSQ/queue. Requires confirm: true.",
      inputSchema: {
        connectionId: z.string(),
        ...buildObjectSchema,
        confirm: z.boolean().describe("Must be true to queue compile.")
      }
    },
    async (input) => {
      requireConfirmation(input.confirm, "queue TD/OMS compile");
      const response = await tdomsPost(store, input.connectionId, "OMQRSQ", "/queue", compileQueueBody(input), clientFactory);
      return result({ ok: true, response });
    }
  );

  server.registerTool(
    "tdoms_compile_queue_release",
    {
      description: "Release one object or a whole task from the compile queue through OMQRSQ/release. Requires confirm: true.",
      inputSchema: {
        connectionId: z.string(),
        ...buildObjectSchema,
        confirm: z.boolean().describe("Must be true to release compile queue.")
      }
    },
    async (input) => {
      requireConfirmation(input.confirm, "release TD/OMS compile queue");
      const response = await tdomsPost(store, input.connectionId, "OMQRSQ", "/release", compileQueueBody(input), clientFactory);
      return result({ ok: true, response });
    }
  );

  server.registerTool(
    "tdoms_compile_queue_delete",
    {
      description: "Delete held compile-queue entries through OMQRSQ/delete. Requires confirm: true.",
      inputSchema: {
        connectionId: z.string(),
        ...buildObjectSchema,
        clearAll: z.boolean().default(false).describe("Delete all occurrences for the object when true."),
        confirm: z.boolean().describe("Must be true to delete compile queue entries.")
      }
    },
    async (input) => {
      requireConfirmation(input.confirm, "delete TD/OMS compile queue entries");
      const response = await tdomsPost(store, input.connectionId, "OMQRSQ", "/delete", compileQueueBody(input, { clearAll: input.clearAll }), clientFactory);
      return result({ ok: true, response });
    }
  );

  server.registerTool(
    "tdoms_parse_compile_events",
    {
      description: "Parse IBM i EVF compile event records through OMQREV/parseEvent for a library/member.",
      inputSchema: {
        connectionId: z.string(),
        library: z.string().max(10),
        memberName: z.string().max(10)
      }
    },
    async ({ connectionId, library, memberName }) => {
      const response = await tdomsPost(store, connectionId, "OMQREV", "/parseEvent", { library, memberName }, clientFactory);
      return result({ ok: true, response });
    }
  );

  registerActionTool(server, {
    name: "tdoms_transfer_action",
    description: "Run TD/OMS transfer/checkout/promote flow actions through OMQRTO: select, prepare, execute, cancel, or progress. select/prepare/execute/cancel require confirm: true; progress is read-only.",
    service: "OMQRTO",
    actions: ["/select", "/prepare", "/execute", "/cancel", "/progress"],
    store,
    clientFactory,
    confirm: ({ action }) => action !== "/progress"
  });

  registerActionTool(server, {
    name: "tdoms_solution_action",
    description: "Run TD/OMS solution actions through OMQRSO, including connect, disconnect, change, lock, unlock, move, and multi operations. Requires confirm: true.",
    service: "OMQRSO",
    actions: ["/change", "/connect", "/disconnect", "/lock", "/unlock", "/move", "/multiChange", "/multiDisconnect", "/multiLock", "/multiMove", "/multiUnlock"],
    store,
    clientFactory,
    confirm: true,
    validateBody: validateSolutionActionBody
  });

  registerActionTool(server, {
    name: "tdoms_branch_action",
    description: "Run TD/OMS branch actions through OMQBRN: add, change, delete, status, stash, restore, or purge. Requires confirm: true.",
    service: "OMQRBR",
    actions: ["/add", "/change", "/delete", "/status", "/stash", "/restore", "/purge"],
    store,
    clientFactory,
    confirm: true
  });

  registerActionTool(server, {
    name: "tdoms_spool_action",
    description: "Run TD/OMS spool file actions through OMQRSF: list, fetch, or delete. delete requires confirm: true; list/fetch are read-only.",
    service: "OMQRSF",
    actions: ["/list", "/fetch", "/delete"],
    store,
    clientFactory,
    confirm: ({ action }) => action === "/delete"
  });

  registerActionTool(server, {
    name: "tdoms_log_action",
    description: "Read TD/OMS log history/details through OMQLOG: getLogHistory, listMessages, or getMessage.",
    service: "OMQRLH",
    actions: ["/getLogHistory", "/listMessages", "/getMessage"],
    store,
    clientFactory,
    confirm: false
  });

  registerActionTool(server, {
    name: "tdoms_remote_job_action",
    description: "Run TD/OMS remote job monitor actions through OMQJOB: close or reopen. Requires confirm: true.",
    service: "OMQRRJ",
    actions: ["/close", "/reopen"],
    store,
    clientFactory,
    confirm: true
  });

  registerActionTool(server, {
    name: "tdoms_object_action",
    description: "Run TD/OMS object/component actions through OMQROB: add, change, delete, relation, refill, or close. Requires confirm: true.",
    service: "OMQROB",
    actions: ["/add", "/change", "/delete", "/jobRelation", "/objectRelation", "/refill", "/close"],
    store,
    clientFactory,
    confirm: true
  });

  registerActionTool(server, {
    name: "tdoms_comment_action",
    description: "Run TD/OMS comment actions through OMQCMT. Requires confirm: true.",
    service: "OMQRCM",
    actions: ["/add", "/change", "/delete", "/reply"],
    store,
    clientFactory,
    confirm: true
  });

  registerActionTool(server, {
    name: "tdoms_label_action",
    description: "Run TD/OMS label actions through OMQLBL. Requires confirm: true except list/read style calls.",
    service: "OMQRLB",
    actions: ["/add", "/change", "/delete", "/label", "/unlabel"],
    store,
    clientFactory,
    confirm: true
  });

  registerActionTool(server, {
    name: "tdoms_user_options_action",
    description: "Run TD/OMS user option actions through OMQRUO. Requires confirm: true.",
    service: "OMQRUO",
    actions: ["/add", "/change", "/copy", "/delete", "/execute"],
    store,
    clientFactory,
    confirm: true
  });

  registerActionTool(server, {
    name: "tdoms_version_conflict_action",
    description: "Run TD/OMS version conflict actions through OMQVCS. Requires confirm: true.",
    service: "OMQRVC",
    actions: ["/confirm"],
    store,
    clientFactory,
    confirm: true
  });

  registerActionTool(server, {
    name: "tdoms_compile_override_action",
    description: "Run TD/OMS compile override actions through OMQRCO: add, change, copy, delete, or authorize. Requires confirm: true.",
    service: "OMQRCO",
    actions: ["/add", "/change", "/copy", "/delete", "/authorize"],
    store,
    clientFactory,
    confirm: true
  });

  registerActionTool(server, {
    name: "tdoms_managed_deployment_action",
    description: "Run TD/OMS managed deployment actions through OMQRMD: hold, release, purge, schedule, or close. Requires confirm: true.",
    service: "OMQRMD",
    actions: ["/hold", "/release", "/purge", "/schedule", "/close"],
    store,
    clientFactory,
    confirm: true
  });

  registerActionTool(server, {
    name: "tdoms_fill_object_action",
    description: "Run TD/OMS fill-object actions through OMQRFO: fillObject or jobStatus. fillObject requires confirm: true; jobStatus is read-only.",
    service: "OMQRFO",
    actions: ["/fillObject", "/jobStatus"],
    store,
    clientFactory,
    confirm: ({ action }) => action === "/fillObject"
  });

  registerActionTool(server, {
    name: "tdoms_new_object_action",
    description: "Raw TD/OMS new-object escape hatch through OMQRNO: add, addDataArea, addIFSObject or location. Prefer tdoms_new_object_create, tdoms_new_source_member_create, tdoms_data_area_create, tdoms_ifs_object_create, or tdoms_new_object_location. OMQRNO/add uses task, environmentCode, newObject, newObjectLibrary, newObjectType, newAttribute, and newSource* field names; it does not use fixNumber, taskNumber, objectCode, objectLibrary, or objectAttribute. Every action except location requires confirm: true.",
    service: "OMQRNO",
    actions: ["/add", "/addDataArea", "/addIFSObject", "/location"],
    store,
    clientFactory,
    confirm: ({ action }) => action !== "/location",
    validateBody: validateNewObjectActionBody
  });

  registerFamilyTools(server, { store, clientFactory });
  registerExtraTools(server, { store, clientFactory, ops: OPS, octo });

  return catalog;
}

function acceptsUndefined(schema) {
  return schema.safeParse(undefined).success;
}

// Fills the connection, and a required application or task, from the working
// context when the caller left them out, then runs the tool.
async function runCatalogTool(store, definition, input = {}) {
  const args = { ...input };
  const applied = {};
  if (definition.config.inputSchema.connectionId && !hasValue(args.connectionId)) {
    args.connectionId = await resolveConnectionId(store, undefined);
  }
  if (definition.defaultable.length > 0) {
    const defaults = await readWorkingContext(store);
    for (const field of definition.defaultable) {
      if (hasValue(args[field])) continue;
      if (!hasValue(defaults[field])) {
        throw new Error(`${definition.name} needs ${field}. Pass it, or save a default with tdoms_set_working_context.`);
      }
      args[field] = defaults[field];
      applied[field] = defaults[field];
    }
  }
  const response = await definition.handler(args);
  if (Object.keys(applied).length > 0 && response?.structuredContent && typeof response.structuredContent === "object") {
    return result({ ...response.structuredContent, defaultsApplied: applied });
  }
  return response;
}

// Tools registered by registerCatalogTools, which sit outside the catalog.
const CATALOG_TOOL_COUNT = 4;

function registerCatalogTools(server, { catalog, loadedGroups, run }) {
  const toolsIn = (groupId) => [...catalog.values()].filter((definition) => definition.group === groupId);

  server.registerTool("tdoms_list_tool_groups", {
    description: "List the tool groups with what each covers, how many tools it holds, and whether its tools are loaded directly. Tools in other groups are called through tdoms_run_tool.",
    inputSchema: {},
    annotations: annotationsFor("tdoms_list_tool_groups")
  }, async () => result({
    ok: true,
    groups: TOOL_GROUPS.map((entry) => ({
      ...entry,
      toolCount: toolsIn(entry.id).length + (entry.id === "core" ? CATALOG_TOOL_COUNT : 0),
      loaded: loadedGroups.includes(entry.id)
    })),
    next: "Call tdoms_describe_tools with a group to see its tools, then tdoms_run_tool to call one."
  }));

  server.registerTool("tdoms_describe_tools", {
    description: "Describe tools from the catalog. Pass a group for a compact list of its tool names and descriptions; pass tool names to get their full input schemas before calling them.",
    inputSchema: {
      group: z.enum(TOOL_GROUPS.map((entry) => entry.id)).optional(),
      tools: z.array(z.string()).max(20).optional().describe("Tool names to return full input schemas for."),
      search: z.string().optional().describe("Only tools whose name or description contains this text.")
    },
    annotations: annotationsFor("tdoms_describe_tools")
  }, async ({ group, tools, search }) => {
    if (tools?.length) {
      const unknown = tools.filter((name) => !catalog.has(name));
      return result({
        ok: unknown.length === 0,
        unknown,
        tools: tools.filter((name) => catalog.has(name)).map((name) => {
          const definition = catalog.get(name);
          return {
            name,
            group: definition.group,
            description: definition.config.description,
            loaded: loadedGroups.includes(definition.group),
            readOnly: definition.config.annotations?.readOnlyHint === true,
            inputSchema: z.toJSONSchema(z.object(definition.config.inputSchema), { io: "input" })
          };
        })
      });
    }
    if (!group && !search) {
      throw new Error("Pass a group, a search text, or tool names.");
    }
    const needle = String(search || "").toLowerCase();
    const matches = [...catalog.values()].filter((definition) =>
      (!group || definition.group === group)
      && (!needle || definition.name.toLowerCase().includes(needle) || String(definition.config.description || "").toLowerCase().includes(needle))
    );
    return result({
      ok: true,
      group,
      count: matches.length,
      tools: matches.map((definition) => ({ name: definition.name, group: definition.group, readOnly: definition.config.annotations?.readOnlyHint === true, description: definition.config.description })),
      next: "Call tdoms_describe_tools with tools: [names] for input schemas, then tdoms_run_tool."
    });
  });

  const dispatch = (tool, args, { readOnly = false } = {}) => {
    const definition = catalog.get(tool);
    if (!definition) {
      throw new Error(`Unknown tool: ${tool}. Use tdoms_describe_tools to find tool names.`);
    }
    if (readOnly && !isReadOnlyTool(tool)) {
      throw new Error(`${tool} is not a read-only tool, so tdoms_run_read_tool will not run it. Use tdoms_run_tool for tools that change TD/OMS.`);
    }
    const parsed = z.object(definition.config.inputSchema).safeParse(args || {});
    if (!parsed.success) {
      throw new Error(`Invalid arguments for ${tool}: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ")}`);
    }
    return run(definition, parsed.data);
  };

  server.registerTool("tdoms_run_tool", {
    description: "Call any catalog tool by name, including tools whose group is not loaded directly. Arguments are validated against that tool's schema; read it first with tdoms_describe_tools. Tools that change TD/OMS still need confirm: true in arguments. For reads, prefer tdoms_run_read_tool, which only runs read-only tools.",
    inputSchema: {
      tool: z.string().describe("Tool name from tdoms_describe_tools."),
      arguments: z.record(z.string(), z.unknown()).default({})
    },
    annotations: annotationsFor("tdoms_run_tool")
  }, async ({ tool, arguments: args }) => dispatch(tool, args));

  server.registerTool("tdoms_run_read_tool", {
    description: "Call a read-only catalog tool by name (tools listed with readOnly: true by tdoms_describe_tools). Refuses any tool that can change TD/OMS; use tdoms_run_tool for those.",
    inputSchema: {
      tool: z.string().describe("Read-only tool name from tdoms_describe_tools."),
      arguments: z.record(z.string(), z.unknown()).default({})
    },
    annotations: annotationsFor("tdoms_run_read_tool")
  }, async ({ tool, arguments: args }) => dispatch(tool, args, { readOnly: true }));
}

function ensureOctoRefresh(store, octo) {
  if (store && typeof store === "object" && !octoReaders.has(store)) {
    octoReaders.set(store, octo.readSession || readOctoSession);
  }
}

const octoReaders = new WeakMap();

export async function startMcpServer({ store, profile, groups } = {}) {
  const selectedProfile = profile || process.env.TDOMS_MCP_PROFILE || "core";
  const server = createMcpServer({ store, profile: selectedProfile, groups });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`TD/OMS MCP server running on stdio (${normalizeProfile(selectedProfile)} profile).`);
}

function registerAgentTools(server, { store, clientFactory, workflowPlans, clock, profile }) {
  const optionalConnectionId = z.string().optional().describe("Saved connection id. Omit when exactly one connection is configured.");
  const contextSchema = z.record(z.string(), z.unknown()).default({});

  registerAliasTool(server, "tdoms_get_current_context", "Resolve the active TD/OMS connection, programmer identity, applications, and environments without requiring Octo sign-in.", {
    connectionId: optionalConnectionId
  }, async ({ connectionId }) => {
    const resolvedId = await resolveConnectionId(store, connectionId);
    const connection = await store.getConnection(resolvedId);
    const systemInfo = await tdomsGet(store, resolvedId, "OMSINFO", "/system", clientFactory);
    const system = summarizeSystemInfo(systemInfo);
    const workingContext = await readWorkingContext(store);
    return result({
      ok: true,
      connection,
      user: {
        tdomsUsername: connection.username,
        programmerId: String(connection.username || "").toUpperCase(),
        email: connection.email
      },
      workingContext,
      defaults: {
        connectionId: resolvedId,
        applicationCode: workingContext.applicationCode || (system.applications.length === 1 ? system.applications[0].applicationCode : undefined),
        taskNumber: workingContext.taskNumber,
        environmentCode: workingContext.environmentCode
      },
      system,
      next: "Save the application and task being worked on with tdoms_set_working_context. Browse tools with tdoms_list_tool_groups."
    });
  });

  registerAliasTool(server, "tdoms_list_capabilities", "List TD/OMS workflows and their option sets, required context, Octo wizard mapping, support level, and execution mode.", {
    support: z.enum(["supported", "unsupported"]).optional(),
    mode: z.enum(["read-only", "mutation"]).optional()
  }, async (input) => {
    const capabilities = CAPABILITIES.filter((capability) =>
      (!input.support || capability.support === input.support) && (!input.mode || capability.mode === input.mode)
    );
    return result({ ok: true, profile, count: capabilities.length, capabilities });
  });

  registerAliasTool(server, "tdoms_discover_options", "Return authoritative TD/OMS choices or structured read records for tasks, source, queues, logs, histories, and other extension-like views. Never guess values when this tool reports unsupported.", {
    connectionId: optionalConnectionId,
    workflow: z.enum(CAPABILITY_IDS).optional(),
    optionSet: z.enum(OPTION_SETS),
    context: contextSchema,
    search: z.string().optional(),
    pageNumber: z.number().int().min(1).default(1),
    recordsPerPage: z.number().int().min(1).max(50).default(50)
  }, async (input) => {
    const resolvedId = await resolveConnectionId(store, input.connectionId);
    const defaults = await readWorkingContext(store);
    const discovered = await discoverOptions({
      store,
      clientFactory,
      connectionId: resolvedId,
      optionSet: input.optionSet,
      context: { ...(defaults.applicationCode ? { applicationCode: defaults.applicationCode } : {}), ...(input.context || {}) },
      search: input.search,
      pageNumber: input.pageNumber ?? 1,
      recordsPerPage: input.recordsPerPage ?? 50
    });
    return result({ ...discovered, workflow: input.workflow, connectionId: resolvedId });
  });

  registerAliasTool(server, "tdoms_plan_workflow", "Create a read-only, ten-minute preview for a TD/OMS mutation. Planning never calls a mutating endpoint.", {
    connectionId: optionalConnectionId,
    workflow: z.enum(CAPABILITY_IDS),
    context: contextSchema,
    selections: contextSchema,
    optionSelections: z.record(z.string(), z.string()).default({}).describe("Chosen option values keyed by option-set name. Supplied values are validated now and again before execution.")
  }, async (input) => {
    prunePlans(workflowPlans, clock());
    const capability = getCapability(input.workflow);
    const connectionId = await resolveConnectionId(store, input.connectionId);
    if (capability.support !== "supported") {
      return result({ ok: false, supported: false, workflow: capability.id, blockers: [capability.note] });
    }
    if (capability.mode !== "mutation" || !capability.execution) {
      return result({ ok: false, supported: true, workflow: capability.id, blockers: [capability.note || "This is a read-only capability and has nothing to execute."] });
    }

    const context = compact(input.context || {});
    const selections = compact(input.selections || {});
    const optionSelections = compact(input.optionSelections || {});
    const defaults = await readWorkingContext(store);
    const defaultsApplied = {};
    for (const field of capability.requiredContext) {
      if (!hasValue(context[field]) && !hasValue(selections[field]) && hasValue(defaults[field])) {
        context[field] = defaults[field];
        defaultsApplied[field] = defaults[field];
      }
    }
    const combined = { ...context, ...selections };
    const missing = capability.requiredContext.filter((field) => !hasValue(combined[field]));
    if (missing.length > 0) {
      return result({
        ok: false,
        supported: true,
        workflow: capability.id,
        blockers: [`Missing required context: ${missing.join(", ")}`],
        optionSets: capability.optionSets
      });
    }

    const optionValidation = await validateOptionSelections({
      store,
      clientFactory,
      connectionId,
      capability,
      context: combined,
      optionSelections
    });
    if (!optionValidation.ok) {
      return result({ ok: false, supported: true, workflow: capability.id, blockers: optionValidation.blockers, optionSets: capability.optionSets });
    }

    const execution = resolveExecution(capability, combined);
    let body;
    let effect;
    const warnings = [];
    if (TICKET_WORKFLOWS.has(capability.id)) {
      const ticket = await planTicketWorkflow({ store, clientFactory, connectionId, capability, context, selections });
      if (!ticket.body) {
        return result({
          ok: false,
          supported: true,
          workflow: capability.id,
          alreadyLinked: ticket.alreadyLinked || undefined,
          existing: ticket.existing,
          choices: ticket.choices,
          blockers: ticket.blockers,
          defaultsApplied
        });
      }
      body = ticket.body;
      Object.assign(defaultsApplied, ticket.defaultsApplied);
      warnings.push(...ticket.warnings);
    } else if (SOLUTION_WORKFLOWS.has(capability.id)) {
      const solution = await planSolutionWorkflow({ store, clientFactory, connectionId, capability, context, selections });
      if (!solution.body) {
        return result({ ok: false, supported: true, workflow: capability.id, blockers: solution.blockers, available: solution.available, defaultsApplied });
      }
      body = solution.body;
      effect = solution.effect;
    } else {
      body = buildWorkflowBody(capability, context, selections);
    }
    const snapshot = await readWorkflowState({ store, clientFactory, connectionId, capability, context: combined });
    const createdAt = clock();
    const expiresAt = createdAt + 10 * 60 * 1000;
    const planId = crypto.randomUUID();
    const plan = {
      planId,
      workflow: capability.id,
      connectionId,
      execution,
      body,
      context,
      selections,
      optionSelections,
      snapshot,
      state: "pending",
      createdAt,
      expiresAt
    };
    plan.digest = digestPlan(plan);
    workflowPlans.set(planId, plan);

    return result({
      ok: true,
      planId,
      workflow: capability.id,
      title: capability.title,
      expiresAt: new Date(expiresAt).toISOString(),
      preview: { execution, body, ...(effect ? { effect } : {}) },
      defaultsApplied,
      optionSets: capability.optionSets,
      warnings: snapshot.ok ? warnings : [...warnings, `Current-state snapshot unavailable: ${snapshot.error}`],
      next: "Review the preview, obtain explicit user approval, then call tdoms_execute_workflow with this planId and confirm: true."
    });
  });

  registerAliasTool(server, "tdoms_execute_workflow", "Execute one previously planned TD/OMS mutation after revalidating current state. Requires the matching planId and confirm: true.", {
    planId: z.string(),
    confirm: z.boolean()
  }, async ({ planId, confirm }) => {
    requireConfirmation(confirm, "execute the planned TD/OMS workflow");
    const plan = workflowPlans.get(planId);
    if (!plan) {
      throw new Error("Workflow plan not found. Create a new plan with tdoms_plan_workflow.");
    }
    if (plan.state !== "pending") {
      throw new Error(`Workflow plan is ${plan.state} and cannot be executed again.`);
    }
    if (clock() >= plan.expiresAt) {
      plan.state = "expired";
      throw new Error("Workflow plan expired. Create and approve a new plan.");
    }
    if (plan.digest !== digestPlan(plan)) {
      throw new Error("Workflow plan integrity check failed. Create a new plan.");
    }

    const capability = getCapability(plan.workflow);
    assertAllowedExecution(capability, plan.execution);
    const optionValidation = await validateOptionSelections({
      store,
      clientFactory,
      connectionId: plan.connectionId,
      capability,
      context: { ...plan.context, ...plan.selections },
      optionSelections: plan.optionSelections
    });
    if (!optionValidation.ok) {
      plan.state = "stale";
      throw new Error(`Selected TD/OMS options changed after planning: ${optionValidation.blockers.join("; ")}`);
    }
    const current = await readWorkflowState({
      store,
      clientFactory,
      connectionId: plan.connectionId,
      capability,
      context: { ...plan.context, ...plan.selections }
    });
    if (plan.snapshot.ok && (!current.ok || current.digest !== plan.snapshot.digest)) {
      plan.state = "stale";
      throw new Error("TD/OMS state changed after planning. Create a new plan and review the updated choices.");
    }

    const response = await tdomsPost(
      store,
      plan.connectionId,
      plan.execution.service,
      plan.execution.path,
      plan.body,
      clientFactory
    );
    plan.state = "executed";
    plan.executedAt = clock();
    plan.response = response;
    return result({ ok: true, planId, workflow: plan.workflow, state: plan.state, response });
  });

  registerAliasTool(server, "tdoms_get_workflow_status", "Get the state and result of a planned workflow without changing TD/OMS.", {
    planId: z.string()
  }, async ({ planId }) => {
    const plan = workflowPlans.get(planId);
    if (!plan) {
      return result({ ok: false, state: "not-found", planId });
    }
    if (plan.state === "pending" && clock() >= plan.expiresAt) {
      plan.state = "expired";
    }
    return result({
      ok: true,
      planId,
      workflow: plan.workflow,
      state: plan.state,
      createdAt: new Date(plan.createdAt).toISOString(),
      expiresAt: new Date(plan.expiresAt).toISOString(),
      executedAt: plan.executedAt ? new Date(plan.executedAt).toISOString() : undefined,
      response: plan.response
    });
  });
}

async function discoverOptions({ store, clientFactory, connectionId, optionSet, context, search, pageNumber, recordsPerPage }) {
  try {
    if (optionSet === "applications" || optionSet === "environments") {
      const raw = await tdomsGet(store, connectionId, "OMSINFO", "/system", clientFactory);
      const applications = summarizeSystemInfo(raw).applications;
      const rows = optionSet === "applications"
        ? applications.map((application) => ({ value: application.applicationCode, label: application.applicationName || application.applicationCode, metadata: application }))
        : applications.flatMap((application) => [
          environmentOption(application, "developmentEnvironment", "Development"),
          environmentOption(application, "productionEnvironment", "Production"),
          environmentOption(application, "emergencyEnvironment", "Emergency")
        ].filter(Boolean));
      return optionResult(optionSet, rows, { kind: "OMSINFO/system", authoritative: true }, search);
    }

    if (optionSet === "transferTargets" || optionSet === "subEnvironments") {
      const application = context.application || context.applicationCode;
      const taskNumber = context.taskNumber || context.task || context.fixNumber;
      if (!application || !taskNumber) {
        return unsupportedOptions(optionSet, ["applicationCode", "taskNumber"], "Transfer target discovery requires application and task context.");
      }
      const response = await tdomsPost(store, connectionId, "OMQRTO", "/select", compact({
        action: context.action || "Checkout",
        application,
        taskNumber,
        fromEnvironment: context.fromEnvironment || " ",
        objectList: context.objectList || []
      }), clientFactory);
      const candidates = optionSet === "subEnvironments"
        ? collectNamedObjects(response, /subenvironment/i)
        : collectNamedObjects(response, /target|environment/i);
      return optionResult(optionSet, candidates.map(normalizeRemoteOption), { kind: "OMQRTO/select", authoritative: true }, search, response);
    }

    if (optionSet === "objectTemplates" || optionSet === "objectLocations") {
      const task = context.task || context.taskNumber || context.fixNumber;
      const required = ["applicationCode", "environmentCode", "objectType", "objectAttribute"].filter((field) => !hasValue(context[field]));
      if (!task) required.push("taskNumber");
      if (required.length > 0) {
        return unsupportedOptions(optionSet, required, "New-object choices are resolved by OMQRNO/location after object context is known.");
      }
      const response = await tdomsPost(store, connectionId, "OMQRNO", "/location", {
        applicationCode: context.applicationCode,
        environmentCode: context.environmentCode,
        task,
        objectType: context.objectType,
        objectAttribute: context.objectAttribute
      }, clientFactory);
      const candidates = optionSet === "objectLocations"
        ? collectLocationOptions(response)
        : collectNamedObjects(response, /template/i);
      return optionResult(optionSet, candidates.map(normalizeRemoteOption), { kind: "OMQRNO/location", authoritative: true }, search, response);
    }

    if (optionSet === "source") {
      const required = ["objectCode", "objectType", "objectLibrary"].filter((field) => !hasValue(context[field]));
      if (required.length > 0) return unsupportedOptions(optionSet, required, "Source reads require an object, type, and library.");
      const response = await tdomsPost(store, connectionId, "OMRSRC", "/object/get", compact({
        applicationCode: context.applicationCode,
        taskNumber: context.taskNumber || context.task || context.fixNumber,
        path: context.path,
        objectCode: context.objectCode,
        objectType: context.objectType,
        objectLibrary: context.objectLibrary,
        memberCode: context.memberCode,
        pageNumber: context.pageNumber || 1
      }), clientFactory);
      return {
        ...optionResult(optionSet, [{
          value: [context.objectLibrary, context.objectCode, context.memberCode].filter(Boolean).join("/"),
          label: context.memberCode || context.objectCode,
          metadata: response
        }], { kind: "OMRSRC/object/get", authoritative: true }, search),
        sourceTextUtf8: decodeBase64Text(response?.sourceCode),
        sourceCodeBase64: response?.sourceCode
      };
    }

    if (optionSet === "spoolFiles") {
      const response = await tdomsPost(store, connectionId, "OMQRSF", "/list", context, clientFactory);
      const candidates = collectNamedObjects(response, /spool|record|file/i);
      return optionResult(optionSet, candidates.map(normalizeRemoteOption), { kind: "OMQRSF/list", authoritative: true }, search, response);
    }

    if (optionSet === "logs") {
      const response = await tdomsPost(store, connectionId, "OMQRLH", "/getLogHistory", compact({
        applicationCode: context.applicationCode,
        fixNumber: context.fixNumber || context.taskNumber || context.task,
        qualifiedJobName: context.qualifiedJobName,
        pageNumber: context.pageNumber || pageNumber,
        recordsPerPage: context.recordsPerPage || recordsPerPage
      }), clientFactory);
      const candidates = collectNamedObjects(response, /log|record|message/i);
      return optionResult(optionSet, candidates.map(normalizeRemoteOption), { kind: "OMQRLH/getLogHistory", authoritative: true }, search, response);
    }

    if (optionSet === "dependencies") {
      const endpointPath = context.path || buildImpactPath(context);
      if (!endpointPath) return unsupportedOptions(optionSet, ["path or objectCode/objectType/objectLibrary/memberCode"], "Dependency reads require a complete OMQRIA reference path.");
      const response = await tdomsGet(store, connectionId, "OMQRIA", endpointPath, clientFactory);
      const candidates = collectObjectNodes(response?.reportResult || response);
      return optionResult(optionSet, candidates.map(normalizeRemoteOption), { kind: `OMQRIA${endpointPath}`, authoritative: true }, search, response);
    }

    const spec = DATABASE_OPTION_SPECS[optionSet];
    if (!spec) {
      return unsupportedOptions(optionSet, [], "No documented TD/OMS source is available for this option set.");
    }
    const contextualSelections = optionContextSelections(context, spec);
    if (optionSet === "tasks" && !context.programmer && context.allUsers !== true) {
      const connection = await store.getConnection(connectionId);
      if (connection?.username) contextualSelections.push({ field: "programmer", value: String(connection.username).toUpperCase(), operator: "EQ" });
    }
    const response = await queryDatabase(store, connectionId, {
      table: spec.table,
      returnFields: spec.fields,
      fieldSelections: contextualSelections,
      pageNumber,
      recordsPerPage,
      returnTotalRecords: true,
      distinct: spec.distinct !== false
    }, clientFactory);
    const rows = extractRecords(response);
    const options = rows.map((row) => optionFromRecord(row, spec)).filter((option) => option.value);
    return optionResult(optionSet, options, { kind: `OMRDBA/${spec.table}`, authoritative: spec.authoritative !== false }, search, response);
  } catch (error) {
    return {
      ok: true,
      supported: false,
      optionSet,
      source: { kind: "unavailable", authoritative: false },
      options: [],
      warnings: [String(error?.message || error)],
      next: "Use a documented site-specific TD/OMS source or ask the user for this value. Do not guess."
    };
  }
}

const DATABASE_OPTION_SPECS = {
  programmers: { table: "OMXFix", fields: ["programmer"], value: ["programmer"], contextFields: ["applicationCode"], authoritative: false },
  userClasses: { table: "OMXFix", fields: ["programmer"], value: ["programmer"], contextFields: ["applicationCode"], authoritative: false },
  taskStatuses: { table: "OMXFix", fields: ["fixStatus"], value: ["fixStatus"], contextFields: ["applicationCode"], authoritative: false },
  taskTypes: { table: "OMXFix", fields: ["fixType"], value: ["fixType"], contextFields: ["applicationCode"], authoritative: false },
  releases: { table: "OMXFix", fields: ["release"], value: ["release"], contextFields: ["applicationCode"], authoritative: false },
  priorities: { table: "OMXFix", fields: ["priorityNumeric"], value: ["priorityNumeric"], contextFields: ["applicationCode"], authoritative: false },
  branchesPaths: { table: "OMXTransferPath", fields: ["pathCode", "transferPathDescription", "pathType"], value: ["pathCode"], label: ["transferPathDescription", "pathCode"], contextFields: ["applicationCode"] },
  taskObjects: { table: "OMXSolutionExtended", value: ["objectCode", "memberCode"], label: ["objectDescription", "objectCode"], contextFields: ["applicationCode", "taskNumber", "objectCode", "objectType", "objectLibrary", "memberCode"] },
  solutions: { table: "OMXSolutionExtended", value: ["solutionNumber", "objectCode", "memberCode"], label: ["shortSolutionDescription", "objectDescription", "objectCode"], contextFields: ["applicationCode", "taskNumber", "objectCode", "objectType", "objectLibrary", "memberCode"] },
  completionReasons: { table: "OMXFix", fields: ["reasonCode"], value: ["reasonCode"], contextFields: ["applicationCode"], authoritative: false },
  ratificationReasons: { table: "OMXFix", fields: ["reasonCode"], value: ["reasonCode"], contextFields: ["applicationCode"], authoritative: false },
  memberAttributes: { table: "OMXObjectDetailExtended", fields: ["memberAttributeMBSEU"], value: ["memberAttributeMBSEU"], contextFields: ["applicationCode", "objectCode", "objectLibrary", "memberCode"] },
  solutionTypes: { table: "OMXSolutionExtended", fields: ["solutionType"], value: ["solutionType"], contextFields: ["applicationCode"], authoritative: false },
  compileOverrides: { table: "OMXSolutionOverride", value: ["objectCode", "relatedObjectCode", "statusField"], label: ["objectCode", "relatedObjectCode", "statusField"], contextFields: ["applicationCode", "taskNumber", "objectCode", "objectType", "memberCode"] },
  labels: { table: "OMXLabel", value: ["labelCode", "labelID"], label: ["labelDescription", "labelCode"], contextFields: [] },
  revisions: { table: "OMXObjectTransferHistory", value: ["transferCode", "versionNumber", "systemDate"], label: ["objectCode", "transferCode", "versionNumber"], contextFields: ["applicationCode", "objectCode", "objectType", "memberCode"] },
  conflicts: { table: "OMXObjectVersionConflict", value: ["conflictNumber", "objectCode"], label: ["conflictDescription", "objectCode"], contextFields: ["applicationCode", "objectCode", "objectType", "memberCode"] },
  remoteJobs: { table: "OMXRemoteJobMonitorExtended", value: ["transferCode", "qualifiedJobName"], label: ["shortFixDescription", "transferCode", "qualifiedJobName"], contextFields: ["applicationCode", "taskNumber"] },
  trackerLinks: { table: LINK_TABLE, fields: ["productCode", "urlToProduct"], value: ["productCode"], label: ["urlToProduct", "productCode"], contextFields: ["applicationCode"] },
  userOptions: { table: "OMXUserOption", value: ["userOption3", "userOption", "optionCode"], label: ["userOptionDescription", "description", "userOption3"], contextFields: [] },
  tasks: { table: "OMXFix", value: ["fixNumber"], label: ["shortFixDescription", "fixNumber"], distinct: false, contextFields: ["applicationCode", "taskNumber"] },
  requests: { table: "OMXRequest", value: ["requestNumber"], label: ["shortRequestDescription", "requestNumber"], distinct: false, contextFields: ["applicationCode", "requestNumber"] },
  components: { table: "OMXObjectExtended", value: ["objectCode", "memberCode"], label: ["objectDescription", "objectCode"], distinct: false, contextFields: ["applicationCode", "objectCode", "objectType", "objectLibrary", "memberCode"] },
  connectionLists: { table: "OMXConnectionListExtended", value: ["connectionListCode", "listCode"], label: ["connectionListDescription", "connectionListCode"], distinct: false, contextFields: ["applicationCode"] },
  buildQueue: { table: "OMXCreateObjectMonitorExtended", value: ["qualifiedJobName", "objectCode"], label: ["statusDescription", "objectCode"], distinct: false, contextFields: ["applicationCode", "taskNumber", "objectCode", "objectType", "objectLibrary", "memberCode"] },
  compileResults: { table: "OMXCreateObjectMonitorExtended", value: ["qualifiedJobName", "objectCode"], label: ["compileStatus", "objectCode"], distinct: false, contextFields: ["applicationCode", "taskNumber", "objectCode", "objectType", "objectLibrary", "memberCode"] },
  transferHistory: { table: "OMXObjectTransferHistory", value: ["transferCode", "objectCode"], label: ["objectCode", "transferCode"], distinct: false, contextFields: ["applicationCode", "objectCode", "objectType", "memberCode"] },
  trackerRecords: { table: "OMXRequestTaskLink", value: ["uUID", "urlToItem", "taskNumber"], label: ["remoteIssueInformation", "taskNumber", "requestNumber"], distinct: false, contextFields: ["applicationCode", "taskNumber", "requestNumber"], taskField: "taskNumber" },
  dashboards: { table: "OMDSH", value: ["uUID", "dashboardCode", "name"], label: ["descriptionType", "dashboardDescription", "name", "dashboardCode"], distinct: false, contextFields: [] }
};

async function readWorkflowState({ store, clientFactory, connectionId, capability, context }) {
  if (!capability.stateTable) {
    return { ok: true, digest: hashValue({ workflow: capability.id, context: stableValue(context) }), records: [] };
  }
  try {
    const response = await queryDatabase(store, connectionId, {
      table: capability.stateTable,
      fieldSelections: optionContextSelections(context, { taskField: taskFieldFor(capability.stateTable) }),
      pageNumber: 1,
      recordsPerPage: 50,
      returnTotalRecords: true
    }, clientFactory);
    const failure = tdomsFailure(response);
    if (failure) return { ok: false, error: failure };
    const records = extractRecords(response);
    return { ok: true, digest: hashValue(records), records };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

async function resolveConnectionId(store, requestedId) {
  const connections = await store.listConnections();
  if (requestedId) {
    if (!connections.some((connection) => connection.id === requestedId)) {
      throw new Error(`Connection not found: ${requestedId}`);
    }
    return requestedId;
  }
  if (connections.length === 1) {
    return connections[0].id;
  }
  if (connections.length === 0) {
    throw new Error("No TD/OMS connection is configured. Add one with `tdoms-mcp ui` or `tdoms-mcp login`, or import the Octo sign-in with tdoms_connection_import_octo.");
  }
  const { activeConnectionId } = await readWorkingContext(store);
  if (activeConnectionId && connections.some((connection) => connection.id === activeConnectionId)) {
    return activeConnectionId;
  }
  throw new Error(`Multiple TD/OMS connections are configured. Pass connectionId or set activeConnectionId with tdoms_set_working_context: ${connections.map((connection) => `${connection.name} (${connection.id})`).join(", ")}`);
}

function resolveExecution(capability, values) {
  const execution = { ...capability.execution };
  if (capability.id === "transfer" && values.transferNumber) {
    execution.path = "/execute";
  }
  if (capability.id === "compile-override" && ["add", "change", "copy", "delete", "authorize"].includes(values.action)) {
    execution.path = `/${values.action}`;
  }
  if (capability.id === "manage-label" && ["add", "change", "delete", "label", "unlabel"].includes(values.action)) {
    execution.path = `/${values.action}`;
  }
  return execution;
}

function buildWorkflowBody(capability, context, selections) {
  if (selections.requestBody && typeof selections.requestBody === "object" && !Array.isArray(selections.requestBody)) {
    return compact(selections.requestBody);
  }
  const body = compact({ ...context, ...selections });
  delete body.requestBody;
  delete body.action;
  if (capability.id === "new-object" && body.taskNumber && !body.task) {
    body.task = body.taskNumber;
    delete body.taskNumber;
  }
  if (capability.id === "transfer") {
    if (body.applicationCode && !body.application) body.application = body.applicationCode;
    delete body.applicationCode;
  }
  return body;
}

async function readLinkRows(store, connectionId, clientFactory, input) {
  const response = await queryDatabase(store, connectionId, {
    table: LINK_TABLE,
    returnTotalRecords: false,
    pageNumber: 1,
    recordsPerPage: 50,
    ...input
  }, clientFactory);
  const failure = tdomsFailure(response);
  if (failure) throw new Error(`Could not read ${LINK_TABLE}: ${failure}`);
  return extractRecords(response);
}

async function readTaskLinkRows(store, connectionId, clientFactory, applicationCode, taskNumber) {
  return readLinkRows(store, connectionId, clientFactory, {
    fieldSelections: [
      { field: "applicationCode", value: applicationCode, operator: "EQ" },
      { field: "taskNumber", value: taskNumber, operator: "EQ" }
    ]
  });
}

async function planTicketWorkflow({ store, clientFactory, connectionId, capability, context, selections }) {
  const raw = selections.requestBody && typeof selections.requestBody === "object" && !Array.isArray(selections.requestBody)
    ? selections.requestBody
    : {};
  const input = { ...context, ...raw, ...selections };
  delete input.requestBody;
  const kind = capability.id === "unlink-task-from-issue" ? "unlink" : "link";
  const fields = normalizeTicketFields(input, "link");
  try {
    const taskRows = hasValue(fields.applicationCode) && hasValue(fields.taskNumber)
      ? await readTaskLinkRows(store, connectionId, clientFactory, fields.applicationCode, fields.taskNumber)
      : [];
    let products = [];
    let recentRows = [];
    if (kind === "link") {
      const application = [{ field: "applicationCode", value: fields.applicationCode, operator: "EQ" }];
      products = await readLinkRows(store, connectionId, clientFactory, {
        fieldSelections: application,
        returnFields: ["productCode", "urlToProduct"],
        distinct: true
      });
      recentRows = await readLinkRows(store, connectionId, clientFactory, {
        fieldSelections: application,
        sortFields: [{ fieldName: "creationDate", sortBy: "DESC" }, { fieldName: "creationTime", sortBy: "DESC" }]
      });
    }
    const resolved = resolveTicketRequest({ kind, input, products, recentRows, taskRows });
    return { warnings: [], defaultsApplied: {}, ...resolved };
  } catch (error) {
    return { blockers: [String(error?.message || error)] };
  }
}

function assertAllowedExecution(capability, execution) {
  const allowed = new Set([`${capability.execution?.service}${capability.execution?.path}`]);
  if (capability.id === "transfer") allowed.add("OMQRTO/execute");
  if (capability.id === "compile-override") ["add", "change", "copy", "delete", "authorize"].forEach((action) => allowed.add(`OMQRCO/${action}`));
  if (capability.id === "manage-label") ["add", "change", "delete", "label", "unlabel"].forEach((action) => allowed.add(`OMQRLB/${action}`));
  if (!allowed.has(`${execution.service}${execution.path}`)) {
    throw new Error(`Execution endpoint is not allowed for workflow ${capability.id}.`);
  }
}

function optionContextSelections(context, spec = {}) {
  const allowed = new Set(spec.contextFields || ["applicationCode", "taskNumber", "requestNumber", "pathCode", "objectCode", "objectType", "objectLibrary", "memberCode"]);
  return compactArray([
    allowed.has("applicationCode") && context.applicationCode && { field: "applicationCode", value: context.applicationCode, operator: "EQ" },
    allowed.has("taskNumber") && (context.taskNumber || context.task || context.fixNumber) && { field: spec.taskField || "fixNumber", value: context.taskNumber || context.task || context.fixNumber, operator: "EQ" },
    allowed.has("requestNumber") && context.requestNumber && { field: "requestNumber", value: context.requestNumber, operator: "EQ" },
    allowed.has("pathCode") && context.pathCode && { field: "pathCode", value: context.pathCode, operator: "EQ" },
    allowed.has("objectCode") && context.objectCode && { field: "objectCode", value: context.objectCode, operator: "EQ" },
    allowed.has("objectType") && context.objectType && { field: "objectType", value: context.objectType, operator: "EQ" },
    allowed.has("objectLibrary") && context.objectLibrary && { field: "objectLibrary", value: context.objectLibrary, operator: "EQ" },
    allowed.has("memberCode") && context.memberCode && { field: "memberCode", value: context.memberCode, operator: "EQ" }
  ]);
}

function buildImpactPath(context) {
  if (![context.objectCode, context.objectType, context.objectLibrary, context.memberCode].every(hasValue)) return undefined;
  return `/ref/${encodeURIComponent(context.objectCode)}/${encodeURIComponent(context.objectType)}/${encodeURIComponent(context.objectLibrary)}/${encodeURIComponent(context.memberCode)}`;
}

function extractRecords(response) {
  if (Array.isArray(response)) return response;
  for (const candidate of [response?.records, response?.listOutput?.records, response?.data?.records, response?.result?.records]) {
    if (Array.isArray(candidate)) return candidate;
  }
  return [];
}

function optionFromRecord(record, spec) {
  const value = firstValue(record, spec.value || []);
  const label = firstValue(record, spec.label || spec.value || []) || value;
  return { value: String(value || ""), label: String(label || value || ""), enabled: true, selected: false, description: "", metadata: record };
}

function firstValue(record, fields) {
  for (const field of fields) {
    if (hasValue(record?.[field])) return record[field];
  }
  return undefined;
}

function optionResult(optionSet, options, source, search, raw) {
  const failure = tdomsFailure(raw);
  if (failure) {
    return {
      ok: true,
      supported: false,
      optionSet,
      source: { ...source, authoritative: false },
      count: 0,
      options: [],
      warnings: [failure],
      next: "Use another documented TD/OMS source or ask the user. Do not guess."
    };
  }
  const normalized = deduplicateOptions(options.map(normalizeOption));
  const filtered = search
    ? normalized.filter((option) => `${option.value} ${option.label} ${option.description}`.toLowerCase().includes(search.toLowerCase()))
    : normalized;
  const warnings = [];
  if (source.authoritative === false) warnings.push("Choices are inferred from existing TD/OMS records; confirm site policy when the workflow requires an authoritative configured list.");
  if (filtered.length === 0) warnings.push("TD/OMS returned no choices for the supplied context.");
  return {
    ok: true,
    supported: true,
    optionSet,
    source,
    count: filtered.length,
    options: filtered,
    warnings,
    next: filtered.length > 0 ? "Choose one of these returned values; do not substitute an unlisted value." : "Review the context or ask the user for guidance.",
    raw
  };
}

function tdomsFailure(response) {
  if (!response || typeof response !== "object") return undefined;
  const status = response.returnStatus?.status || response.status;
  if (!/^\*(TERM|ERROR|FAIL)/i.test(String(status || ""))) return undefined;
  const messages = response.returnStatus?.messages || response.messages;
  const values = Array.isArray(messages) ? messages : messages ? [messages] : [];
  return values
    .map((message) => message?.messageTextExtended || message?.messageText || message?.message || String(message))
    .filter(Boolean)
    .join("; ") || `TD/OMS returned terminal status ${status}.`;
}

function unsupportedOptions(optionSet, requiredContext, warning) {
  return {
    ok: true,
    supported: false,
    optionSet,
    requiredContext,
    source: { kind: "unavailable", authoritative: false },
    options: [],
    warnings: [warning],
    next: "Supply the missing context or ask the user. Do not guess."
  };
}

function environmentOption(application, field, role) {
  const value = application[field];
  if (!hasValue(value)) return undefined;
  return { value, label: `${value} (${role})`, metadata: { applicationCode: application.applicationCode, role } };
}

function collectNamedObjects(value, keyPattern, output = []) {
  if (!value || typeof value !== "object") return output;
  if (Array.isArray(value)) {
    for (const entry of value) collectNamedObjects(entry, keyPattern, output);
    return output;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (keyPattern.test(key) && Array.isArray(entry)) {
      output.push(...entry.map((item) => typeof item === "object" ? item : { value: item }));
    } else if (entry && typeof entry === "object") {
      collectNamedObjects(entry, keyPattern, output);
    }
  }
  return output;
}

function collectObjectNodes(value, output = []) {
  if (!value || typeof value !== "object") return output;
  if (Array.isArray(value)) {
    for (const entry of value) collectObjectNodes(entry, output);
    return output;
  }
  if (hasValue(value.objectCode) || hasValue(value.refLink)) output.push(value);
  for (const entry of Object.values(value)) {
    if (entry && typeof entry === "object") collectObjectNodes(entry, output);
  }
  return output;
}

function collectLocationOptions(response) {
  const options = [];
  for (const [field, label] of [
    ["objectLibrary", "Object library"],
    ["sourceLibrary", "Source library"],
    ["sourceFile", "Source file"],
    ["environmentCode", "Environment"]
  ]) {
    if (hasValue(response?.[field])) options.push({ value: response[field], label: `${response[field]} (${label})`, field });
  }
  options.push(...collectNamedObjects(response, /location|library|source/i));
  return options;
}

function normalizeRemoteOption(value) {
  if (!value || typeof value !== "object") return { value: String(value || "") };
  return {
    value: firstValue(value, ["value", "refLink", "spoolFileName", "qualifiedJobName", "transferCode", "messageId", "environmentCode", "targetEnvironment", "objectCode", "code", "id", "name", "library", "templateName"]),
    label: firstValue(value, ["label", "description", "objectDescription", "messageText", "environmentDescription", "name", "spoolFileName", "qualifiedJobName", "value", "environmentCode", "targetEnvironment", "objectCode"]),
    enabled: value.enabled !== false && value.disabled !== true,
    selected: value.selected === true,
    description: value.description || "",
    metadata: value
  };
}

function normalizeOption(option) {
  return {
    value: String(option.value ?? ""),
    label: String(option.label ?? option.value ?? ""),
    enabled: option.enabled !== false,
    selected: option.selected === true,
    description: String(option.description || ""),
    metadata: option.metadata || {}
  };
}

function deduplicateOptions(options) {
  const seen = new Set();
  return options.filter((option) => {
    if (!option.value || seen.has(option.value)) return false;
    seen.add(option.value);
    return true;
  });
}

function digestPlan(plan) {
  return hashValue({
    planId: plan.planId,
    workflow: plan.workflow,
    connectionId: plan.connectionId,
    execution: plan.execution,
    body: plan.body,
    context: plan.context,
    selections: plan.selections,
    optionSelections: plan.optionSelections,
    snapshot: plan.snapshot,
    createdAt: plan.createdAt,
    expiresAt: plan.expiresAt
  });
}

async function validateOptionSelections({ store, clientFactory, connectionId, capability, context, optionSelections }) {
  const blockers = [];
  for (const [optionSet, selectedValue] of Object.entries(optionSelections || {})) {
    if (!capability.optionSets.includes(optionSet)) {
      blockers.push(`${optionSet} is not an option set for ${capability.id}`);
      continue;
    }
    const discovered = await discoverOptions({
      store,
      clientFactory,
      connectionId,
      optionSet,
      context,
      pageNumber: 1,
      recordsPerPage: 50
    });
    if (!discovered.supported) {
      blockers.push(`${optionSet} could not be validated: ${discovered.warnings?.join("; ") || "source unavailable"}`);
      continue;
    }
    const match = discovered.options.find((option) => option.value === String(selectedValue));
    if (!match) blockers.push(`${selectedValue} is not a current ${optionSet} choice`);
    else if (!match.enabled) blockers.push(`${selectedValue} is currently disabled for ${optionSet}`);
  }
  return { ok: blockers.length === 0, blockers };
}

function hashValue(value) {
  return crypto.createHash("sha256").update(JSON.stringify(stableValue(value))).digest("hex");
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
}

function prunePlans(plans, now) {
  for (const [planId, plan] of plans) {
    if (plan.state !== "pending" && now - (plan.executedAt || plan.expiresAt) > 10 * 60 * 1000) plans.delete(planId);
  }
}

function hasValue(value) {
  return value !== undefined && value !== null && String(value).trim() !== "";
}

function normalizeProfile(profile) {
  const normalized = String(profile || "core").toLowerCase();
  if (!["core", "full"].includes(normalized)) {
    throw new Error(`Unknown TD/OMS MCP profile: ${profile}. Expected core or full.`);
  }
  return normalized;
}

async function queryDatabase(store, connectionId, input, clientFactory) {
  return tdomsPost(store, connectionId, "OMRDBA", "/get", compact({
    listInput: {
      table: input.table,
      pageNumber: input.pageNumber,
      recordsPerPage: input.recordsPerPage,
      returnTotalRecords: input.returnTotalRecords,
      returnFields: input.returnFields,
      whereClause: input.whereClause,
      fieldSelections: input.fieldSelections,
      distinct: input.distinct,
      schemaOverride: input.schemaOverride
    },
    sortFields: input.sortFields,
    returnExtendedMessageText: true
  }), clientFactory);
}

async function tdomsPost(store, connectionId, service, path, body, clientFactory) {
  const { connection, client, token } = await getAuthenticatedClient(store, connectionId, clientFactory);
  try {
    return await client.post(service, path, body, token);
  } catch (error) {
    if (!isUnauthorized(error)) {
      throw error;
    }

    const login = await loginAndSave(store, connection.id, clientFactory);
    return login.client.post(service, path, body, login.token);
  }
}

async function tdomsGet(store, connectionId, service, path, clientFactory) {
  const { connection, client, token } = await getAuthenticatedClient(store, connectionId, clientFactory);
  try {
    if (typeof client.get === "function") {
      return await client.get(service, path, token);
    }
    return await client.request(service, path, { method: "GET", token });
  } catch (error) {
    if (!isUnauthorized(error)) {
      throw error;
    }

    const login = await loginAndSave(store, connection.id, clientFactory);
    if (typeof login.client.get === "function") {
      return login.client.get(service, path, login.token);
    }
    return login.client.request(service, path, { method: "GET", token: login.token });
  }
}

async function readAllSourcePages(store, connectionId, input, clientFactory) {
  const first = await readSourcePage(store, connectionId, input, input.pageNumber && input.pageNumber > 0 ? input.pageNumber : 1, clientFactory);
  const numberOfPages = Math.max(1, Number(first.numberOfPages || 1));
  const pages = [first];

  for (let pageNumber = 2; pageNumber <= numberOfPages; pageNumber += 1) {
    pages.push(await readSourcePage(store, connectionId, input, pageNumber, clientFactory));
  }

  const sourceTextUtf8 = pages.map((page) => decodeBase64Text(page.sourceCode)).join("");
  return {
    response: first,
    pages: pages.map((page) => ({
      pageNumber: page.pageNumber,
      numberOfPages: page.numberOfPages,
      sourceCodeBase64Length: page.sourceCode ? String(page.sourceCode).length : 0
    })),
    sourceTextUtf8,
    sourceCodeBase64: Buffer.from(sourceTextUtf8, "utf8").toString("base64"),
    canEdit: first.canEdit,
    ccsid: first.ccsid,
    sourceType: first.sourceType,
    maximumLineLength: first.maximumLineLength,
    lastChangeDate: first.lastChangeDate,
    numberOfPages
  };
}

async function readSourcePage(store, connectionId, input, pageNumber, clientFactory) {
  return tdomsPost(store, connectionId, "OMRSRC", "/object/get", compact({
    applicationCode: input.applicationCode,
    taskNumber: input.taskNumber,
    path: input.path,
    objectCode: input.objectCode,
    objectType: input.objectType,
    objectLibrary: input.objectLibrary,
    memberCode: input.memberCode,
    pageNumber
  }), clientFactory);
}

async function saveAllSourcePages(store, connectionId, input, clientFactory) {
  const chunks = splitTextByUtf8Bytes(input.sourceText, input.maxPageBytes || 48000);
  const numberOfPages = chunks.length || 1;
  const responses = [];

  for (let index = 0; index < numberOfPages; index += 1) {
    const sourceCode = Buffer.from(chunks[index] || "", "utf8").toString("base64");
    responses.push(await tdomsPost(store, connectionId, "OMRSRC", "/object/save", compact({
      applicationCode: input.applicationCode,
      taskNumber: input.taskNumber,
      path: input.path,
      objectCode: input.objectCode,
      objectType: input.objectType,
      objectLibrary: input.objectLibrary,
      memberCode: input.memberCode,
      pageNumber: index + 1,
      numberOfPages,
      sourceCode,
      ccsid: input.ccsid,
      lastChangeDate: input.lastChangeDate,
      forceSave: input.forceSave
    }), clientFactory));
  }

  return {
    responses,
    numberOfPages,
    savedBytes: Buffer.byteLength(input.sourceText, "utf8")
  };
}

async function getAuthenticatedClient(store, connectionId, clientFactory = (connection) => new TdomsClient(connection)) {
  const connection = await store.getConnection(connectionId, { includeSecrets: true });
  if (!connection) {
    throw new Error(`Connection not found: ${connectionId}`);
  }

  const client = clientFactory(connection);
  if (connection.token) {
    return { connection, client, token: connection.token };
  }

  return loginAndSave(store, connectionId, clientFactory);
}

async function loginAndSave(store, connectionId, clientFactory = (connection) => new TdomsClient(connection)) {
  const connection = await store.getConnection(connectionId, { includeSecrets: true });
  if (!connection) {
    throw new Error(`Connection not found: ${connectionId}`);
  }

  const client = clientFactory(connection);
  const token = connection.password === undefined && connection.source === "octo"
    ? await refreshOctoToken(store, connection)
    : await client.login();
  await store.saveToken(connection.id, token);
  await store.updateStatus(connection.id, {
    lastStatus: "login-ok",
    lastLoginAt: new Date().toISOString()
  });
  return { connection, client, token };
}

// A connection imported from Octo has no saved password. When its token stops
// working, pick up the token Octo wrote after the user signed in again.
async function refreshOctoToken(store, connection) {
  const session = await (octoReaders.get(store) || readOctoSession)();
  const sameServer = session.found
    && String(session.host).toLowerCase() === String(connection.host).toLowerCase()
    && String(session.port) === String(connection.port)
    && String(session.library).toLowerCase() === String(connection.library).toLowerCase();
  if (!sameServer || !session.accessToken || session.tokenExpired === true || session.accessToken === connection.token) {
    throw new Error("The TD/OMS session imported from Octo is no longer valid. Sign in to Octo again, or save a password for this connection with `tdoms-mcp login`.");
  }
  return session.accessToken;
}

function registerActionTool(server, { name, description, service, actions, store, clientFactory, confirm, validateBody }) {
  server.registerTool(
    name,
    {
      description,
      inputSchema: {
        connectionId: z.string(),
        action: z.enum(actions),
        body: z.record(z.string(), z.unknown()).default({}).describe("Request body exactly as documented by the TD/OMS REST API for this action."),
        confirm: z.boolean().optional().describe("Must be true for actions that can create, change, process, delete, release, transfer, close, or otherwise mutate TD/OMS state.")
      }
    },
    async (input) => {
      const needsConfirmation = typeof confirm === "function" ? confirm(input) : confirm;
      if (needsConfirmation) {
        requireConfirmation(input.confirm, `run ${service}${input.action}`);
      }
      if (validateBody) {
        validateBody(input);
      }
      const response = await tdomsPost(store, input.connectionId, service, input.action, input.body, clientFactory);
      return result({ ok: true, response });
    }
  );
}

function validateSolutionActionBody({ action, body = {} }) {
  const dataKey = SOLUTION_ACTION_DATA_KEYS[action];
  if (!dataKey) return;
  const data = body[dataKey];
  if (data === undefined || data === null || (Array.isArray(data) && data.length === 0)) {
    throw new Error(`OMQRSO${action} needs a nested body with ${dataKey} (and interfaceLevel plus processing options); a flat body is read as an unregistered IFS object. Use the typed tdoms_solution_* tools or tdoms_plan_workflow, which build it from the task's solution rows.`);
  }
}

async function readSolutionRows(store, connectionId, clientFactory, applicationCode, taskNumber) {
  const rows = [];
  for (let pageNumber = 1; pageNumber <= 20; pageNumber += 1) {
    const response = await queryDatabase(store, connectionId, {
      table: SOLUTION_TABLE,
      fieldSelections: [
        { field: "applicationCode", value: applicationCode, operator: "EQ" },
        { field: "fixNumber", value: taskNumber, operator: "EQ" }
      ],
      pageNumber,
      recordsPerPage: 50,
      returnTotalRecords: true
    }, clientFactory);
    const failure = tdomsFailure(response);
    if (failure) throw new Error(`Could not read the task's solutions from ${SOLUTION_TABLE}: ${failure}`);
    const page = extractRecords(response);
    rows.push(...page);
    const total = Number(response?.listStatus?.totalRecords ?? 0);
    if (page.length < 50 || (total && rows.length >= total)) break;
  }
  return rows;
}

function solutionSelectors(input) {
  if (Array.isArray(input.solutions) && input.solutions.length > 0) {
    return input.solutions.map((entry) => (typeof entry === "object" && entry ? entry : { objectCode: String(entry) }));
  }
  const selector = {};
  for (const field of Object.keys(SOLUTION_SELECTOR_FIELDS)) {
    if (!["applicationCode", "taskNumber"].includes(field) && hasValue(input[field])) selector[field] = input[field];
  }
  return [selector];
}

// Build an OMQRSO multi request for solutions already on the task.
async function resolveSolutionRequest({ store, clientFactory, connectionId, kind, input }) {
  const applicationCode = input.applicationCode;
  const taskNumber = input.taskNumber || input.fixNumber || input.task;
  const missing = [];
  if (!hasValue(applicationCode)) missing.push("applicationCode");
  if (!hasValue(taskNumber)) missing.push("taskNumber");
  if (missing.length) return { blockers: [`Missing ${missing.join(", ")}.`] };

  const toFix = input.toFix || input.toTaskNumber || input.targetTaskNumber;
  if (kind === "move" && !hasValue(toFix)) return { blockers: ["Moving solutions needs toTaskNumber (the task to move them to)."] };
  if (kind === "change" && ![input.solutionType, input.sourceProcessing, input.overrideCode].some(hasValue)) {
    return { blockers: ["Changing solutions needs solutionType, sourceProcessing or overrideCode."] };
  }

  const rows = await readSolutionRows(store, connectionId, clientFactory, applicationCode, taskNumber);
  const selected = selectSolutions(rows, solutionSelectors(input), { applicationCode, taskNumber });
  if (!selected.rows) return selected;

  const names = selected.rows.map((row) => [row.objectLibrary, row.objectCode || row.iFSObjectCode].filter(hasValue).join("/") + (row.objectType ? ` ${row.objectType}` : "")).join(", ");
  if (kind === "disconnect") {
    const deleteObjectAndSource = isTruthyFlag(input.deleteObjectAndSource) || String(input.disconnectMode || "").toLowerCase() === "delete";
    return {
      body: buildMultiDisconnectRequest(selected.rows, { deleteObjectAndSource }),
      path: "/multiDisconnect",
      effect: deleteObjectAndSource
        ? `Disconnect AND DELETE the object and source from disk: ${names}. This cannot be undone.`
        : `Disconnect only (object and source stay on disk): ${names}.`
    };
  }
  if (kind === "lock") return { body: buildMultiLockRequest(selected.rows), path: "/multiLock", effect: `Lock: ${names}.` };
  if (kind === "unlock") {
    const forceActiveSolution = isTruthyFlag(input.forceActiveSolution);
    return { body: buildMultiUnlockRequest(selected.rows, { forceActiveSolution }), path: "/multiUnlock", effect: `Unlock${forceActiveSolution ? " (forcing the active solution)" : ""}: ${names}.` };
  }
  if (kind === "move") return { body: buildMultiMoveRequest(selected.rows, String(toFix)), path: "/multiMove", effect: `Move to task ${toFix}: ${names}.` };
  return {
    body: buildMultiChangeRequest(selected.rows, { solutionType: input.solutionType, sourceProcessing: input.sourceProcessing, overrideCode: input.overrideCode }),
    path: "/multiChange",
    effect: `Change ${["solutionType", "sourceProcessing", "overrideCode"].filter((field) => hasValue(input[field])).map((field) => `${field} to ${input[field]}`).join(", ")}: ${names}.`
  };
}

async function planSolutionWorkflow({ store, clientFactory, connectionId, capability, context, selections }) {
  const kind = { "disconnect-solutions": "disconnect", "move-solutions": "move", "change-solution-type": "change" }[capability.id];
  try {
    return await resolveSolutionRequest({ store, clientFactory, connectionId, kind, input: { ...context, ...selections } });
  } catch (error) {
    return { blockers: [String(error?.message || error)] };
  }
}

function registerSolutionTools(server, store, clientFactory) {
  const selectorSchema = {};
  for (const [field, description] of Object.entries(SOLUTION_SELECTOR_FIELDS)) {
    selectorSchema[field] = z.string().optional().describe(description);
  }
  const common = {
    connectionId: z.string().optional().describe("Saved connection id. Omit when exactly one connection is configured."),
    ...selectorSchema,
    solutions: z.array(z.object({
      objectCode: z.string().optional(),
      objectType: z.string().optional(),
      memberCode: z.string().optional(),
      objectLibrary: z.string().optional(),
      iFSObjectCode: z.string().optional(),
      iFSDirectoryCode: z.string().optional()
    })).optional().describe("Several solutions of the same task at once; use instead of the single object fields."),
    confirm: z.boolean().optional().describe("Omit to preview the request; pass true to send it.")
  };
  const tools = [
    ["disconnect", "tdoms_solution_disconnect", "Disconnect solutions from a task through OMQRSO/multiDisconnect. Disconnect only by default; deleteObjectAndSource: true also deletes the object and source from disk.", {
      deleteObjectAndSource: z.boolean().optional().describe("true also deletes the object and source from disk. Default false (disconnect only).")
    }],
    ["lock", "tdoms_solution_lock", "Lock solutions of a task through OMQRSO/multiLock.", {}],
    ["unlock", "tdoms_solution_unlock", "Unlock solutions of a task through OMQRSO/multiUnlock.", {
      forceActiveSolution: z.boolean().optional().describe("Force the unlock when another task has the active solution.")
    }],
    ["move", "tdoms_solution_move", "Move solutions from one task to another through OMQRSO/multiMove.", {
      toTaskNumber: z.string().describe("Task to move the solutions to.")
    }],
    ["change", "tdoms_solution_change", "Change solution type, source processing or override code through OMQRSO/multiChange.", {
      solutionType: z.string().optional(),
      sourceProcessing: z.string().optional(),
      overrideCode: z.string().optional()
    }]
  ];
  for (const [kind, name, description, extra] of tools) {
    registerAliasTool(server, name, `${description} The request is built from the task's solution rows; without confirm: true it only previews.`, { ...common, ...extra }, async (input) => {
      const connectionId = await resolveConnectionId(store, input.connectionId);
      const resolved = await resolveSolutionRequest({ store, clientFactory, connectionId, kind, input });
      if (!resolved.body) {
        throw new Error(`${resolved.blockers.join(" ")}${resolved.available?.length ? ` Solutions on the task: ${resolved.available.join("; ")}.` : ""}`);
      }
      const execution = { method: "POST", service: "OMQRSO", path: resolved.path };
      if (input.confirm !== true) {
        return result({ ok: true, preview: true, posted: false, execution, effect: resolved.effect, body: resolved.body, next: `Review the effect and body, obtain user approval, then call ${name} again with confirm: true.` });
      }
      const response = await tdomsPost(store, connectionId, "OMQRSO", resolved.path, resolved.body, clientFactory);
      const failure = tdomsFailure(response);
      return result({ ok: !failure, posted: true, execution, effect: resolved.effect, body: resolved.body, response, ...(failure ? { error: failure } : {}) });
    });
  }

  const connectSchema = { connectionId: common.connectionId };
  for (const [field, description] of Object.entries(CONNECT_FIELDS)) {
    connectSchema[field] = z.string().optional().describe(description);
  }
  connectSchema.forceActiveSolution = z.boolean().optional().describe("Connect even when another task has the active solution.");
  connectSchema.confirm = common.confirm;
  registerAliasTool(server, "tdoms_solution_connect", "Connect an object to a task through OMQRSO/connect. Without confirm: true it only previews the request.", connectSchema, async (input) => {
    const connectionId = await resolveConnectionId(store, input.connectionId);
    assertConnectFields(input);
    const body = buildConnectRequest(input, { forceActiveSolution: input.forceActiveSolution });
    const execution = { method: "POST", service: "OMQRSO", path: "/connect" };
    if (input.confirm !== true) {
      return result({ ok: true, preview: true, posted: false, execution, body, next: "Review the body, obtain user approval, then call tdoms_solution_connect again with confirm: true." });
    }
    let response;
    try {
      response = await tdomsPost(store, connectionId, "OMQRSO", "/connect", body, clientFactory);
    } catch (error) {
      if (error?.statusCode !== 400 || !isSolutionConflict(error.body)) throw error;
      const conflict = rememberConflict(connectionId, error.body, { fromConnectionList: false });
      return result({ ok: false, posted: true, needsDecision: true, execution, body, conflicts: [conflict], next: CONFLICT_NEXT });
    }
    const failure = tdomsFailure(response);
    return result({ ok: !failure, posted: true, execution, body, response, ...(failure ? { error: failure } : {}) });
  });

  registerAliasTool(server, "tdoms_solution_conflict_resolve", "Answer a solution conflict that tdoms_connection_list_process or tdoms_solution_connect returned (for example OMQ400B: the object is already active on another task). Pass the object and the number of the choice the person picked: 1 skips, 2 removes the object from the connection list, 3 and up connect it as that choice says. Without confirm: true it only previews. The person decides the choice; never pick a connect choice for them.", {
    connectionId: common.connectionId,
    applicationCode: z.string(),
    taskNumber: z.string().describe("Task the object is being connected to."),
    objectCode: z.string(),
    objectType: z.string(),
    memberCode: z.string().optional(),
    choice: z.number().int().min(1).describe("Number of the choice, from the conflict's choices."),
    target: z.string().optional().describe("One of the conflict's targets, for a choice that connects an alternative. Defaults to the first."),
    confirm: common.confirm
  }, async (input) => {
    const connectionId = await resolveConnectionId(store, input.connectionId);
    const key = `${connectionId}|${conflictKey(input)}`;
    const pending = pendingConflicts.get(key);
    if (!pending) {
      throw new Error(`No open conflict for ${input.objectCode} ${input.objectType} on task ${input.taskNumber}. Run tdoms_connection_list_process (or tdoms_solution_connect) first; its answer lists the conflict and the choices.`);
    }
    const conflict = describeConflict(pending.body);
    const effect = describeChoice(pending.body, input.choice);
    if (!conflict.choices.some((entry) => entry.choice === input.choice)) {
      throw new Error(`Choice ${input.choice} is not offered. Choices: ${conflict.choices.map((entry) => `${entry.choice} ${entry.text}`).join("; ")}.`);
    }
    if (input.choice === 1) {
      pendingConflicts.delete(key);
      return result({ ok: true, posted: false, skipped: true, effect, conflict });
    }
    if (input.choice === 2) {
      if (input.confirm !== true) return result({ ok: true, preview: true, posted: false, effect, conflict, next: "Call again with confirm: true to remove it from the connection list." });
      const removed = await removeFromConnectionList(store, connectionId, clientFactory, pending.body.solutionResponse);
      pendingConflicts.delete(key);
      return result({ ok: removed.ok, posted: true, effect, conflict, ...(removed.ok ? {} : { error: removed.error }) });
    }
    const system = summarizeSystemInfo(await tdomsGet(store, connectionId, "OMSINFO", "/system", clientFactory));
    const application = system.applications.find((entry) => entry.applicationCode === input.applicationCode);
    const body = buildConflictResolution(pending.body, {
      choice: input.choice,
      target: input.target || conflict.targets[0],
      productionEnvironment: application?.productionEnvironment
    });
    const execution = { method: "POST", service: "OMQRSO", path: "/connect" };
    if (input.confirm !== true) {
      return result({ ok: true, preview: true, posted: false, execution, effect, conflict, body, next: "Tell the person what this choice does and who else has the object, get their go-ahead, then call again with confirm: true." });
    }
    let response;
    try {
      response = await tdomsPost(store, connectionId, "OMQRSO", "/connect", body, clientFactory);
    } catch (error) {
      if (error?.statusCode !== 400 || !isSolutionConflict(error.body)) throw error;
      const again = rememberConflict(connectionId, error.body, pending);
      return result({ ok: false, posted: true, needsDecision: true, execution, body, conflicts: [again], next: CONFLICT_NEXT });
    }
    const failure = tdomsFailure(response);
    if (failure) return result({ ok: false, posted: true, execution, effect, body, response, error: failure });
    pendingConflicts.delete(key);
    const removed = pending.fromConnectionList
      ? await removeFromConnectionList(store, connectionId, clientFactory, pending.body.solutionResponse)
      : { ok: true };
    return result({
      ok: true,
      posted: true,
      execution,
      effect,
      body,
      response,
      ...(removed.ok ? {} : { warning: `Connected, but the entry is still on the connection list: ${removed.error}` }),
      next: `${conflict.object.objectCode} ${conflict.object.objectType} is now on task ${input.taskNumber}. ${conflict.otherTask ? `Task ${conflict.otherTask} still has it too, so the two changes must be brought together before promotion. ` : ""}Check it out with tdoms_transfer_select_targets.`
    });
  });
}

const CONFLICT_NEXT = "Show the person each conflict: the object, the task that already has it, and the numbered choices. Ask which choice to take; a connect choice lets two tasks change the same object, so it is theirs to decide. Then call tdoms_solution_conflict_resolve with the object, the choice number and confirm: true.";

// Conflict answers wait here between the first connect and the person's choice.
const pendingConflicts = new Map();

function rememberConflict(connectionId, body, { fromConnectionList = false } = {}) {
  const conflict = describeConflict(body);
  const key = `${connectionId}|${conflictKey(conflict.object)}`;
  if (pendingConflicts.size > 200) pendingConflicts.delete(pendingConflicts.keys().next().value);
  pendingConflicts.set(key, { body, fromConnectionList });
  // "Remove from connection list" means nothing for an object that was connected directly.
  return fromConnectionList ? conflict : { ...conflict, choices: conflict.choices.filter((choice) => choice.action !== "*REMOVE") };
}

async function removeFromConnectionList(store, connectionId, clientFactory, solution = {}) {
  try {
    const response = await tdomsPost(store, connectionId, "OMQRCL", "/delete", {
      applicationCode: solution.applicationCode,
      connectionListCode: "*USER",
      taskNumber: solution.fixNumber ?? solution.taskNumber,
      objectCode: solution.objectCode,
      objectLibrary: solution.objectLibrary,
      objectType: solution.objectType,
      memberCode: hasValue(solution.memberCode) ? solution.memberCode : "*NONE"
    }, clientFactory);
    const failure = tdomsFailure(response);
    return failure ? { ok: false, error: failure } : { ok: true };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

// Connect the entries of the person's connection list one by one, as Octo does
// after OMQRCL/process is refused. Returns undefined when the list holds
// nothing for the task, so the caller can report the original refusal.
async function connectFromConnectionList({ store, clientFactory, connectionId, input }) {
  const connection = await store.getConnection(connectionId);
  const listCode = hasValue(input.connectionListCode) && input.connectionListCode !== "*USER"
    ? input.connectionListCode
    : String(connection?.username || "").toUpperCase();
  const listed = extractRecords(await queryDatabase(store, connectionId, {
    table: CONNECTION_LIST_TABLE,
    fieldSelections: compactArray([
      { field: "applicationCode", value: input.applicationCode, operator: "EQ" },
      { field: "fixNumber", value: input.taskNumber, operator: "EQ" },
      hasValue(listCode) && { field: "connectionListCode", value: listCode, operator: "EQ" }
    ]),
    pageNumber: 1,
    recordsPerPage: 50,
    returnTotalRecords: true
  }, clientFactory));
  const wanted = (row) => (!hasValue(input.objectCode) || input.objectCode === "*ALL" || sameText(row.objectCode, input.objectCode))
    && (!hasValue(input.objectType) || sameText(row.objectType, input.objectType))
    && (!hasValue(input.objectLibrary) || sameText(row.objectLibrary, input.objectLibrary));
  const seen = new Set();
  const rows = listed.filter(wanted).filter((row) => {
    const key = [row.objectCode, row.objectType, row.memberCode].map((part) => String(part ?? "").trim()).join("|");
    return seen.has(key) ? false : seen.add(key);
  });
  if (rows.length === 0) return undefined;

  const connected = [];
  const conflicts = [];
  const failed = [];
  for (const row of rows) {
    const solution = connectionListRowToSolution(row);
    const name = [row.objectLibrary, row.objectCode].filter(hasValue).join("/") + ` ${row.objectType || ""}`.trimEnd();
    try {
      const response = await tdomsPost(store, connectionId, "OMQRSO", "/connect", buildConflictProbeRequest(solution), clientFactory);
      const failure = tdomsFailure(response);
      if (failure) {
        failed.push({ object: name, error: failure });
        continue;
      }
      connected.push(name);
      await removeFromConnectionList(store, connectionId, clientFactory, solution);
    } catch (error) {
      if (error?.statusCode === 400 && isSolutionConflict(error.body)) {
        conflicts.push(rememberConflict(connectionId, error.body, { fromConnectionList: true }));
      } else {
        failed.push({ object: name, error: String(error?.message || error) });
      }
    }
  }
  const needsDecision = conflicts.length > 0;
  // OMQRCL/process connects every entry it can before it reports the refusal,
  // so read what the task holds now rather than guess.
  let onTask;
  try {
    onTask = extractRecords(await queryDatabase(store, connectionId, {
      table: SOLUTION_TABLE,
      fieldSelections: [
        { field: "applicationCode", value: input.applicationCode, operator: "EQ" },
        { field: "fixNumber", value: input.taskNumber, operator: "EQ" }
      ],
      pageNumber: 1,
      recordsPerPage: 100,
      returnTotalRecords: true
    }, clientFactory)).map((row) => `${row.objectCode} ${row.objectType}`.trim());
  } catch {
    onTask = undefined;
  }
  return {
    ok: !needsDecision && failed.length === 0,
    needsDecision,
    connected,
    ...(onTask ? { onTask } : {}),
    conflicts,
    failed,
    next: needsDecision
      ? CONFLICT_NEXT
      : failed.length
        ? "Some entries could not be connected; see failed."
        : "Connected. Continue with tdoms_transfer_select_targets to check out."
  };
}

// Pre-transfer checks of a prepared transfer: what each check found (OMPTT)
// and who may accept it (OMPTC authorisationCode: 2 programmer, 3 manager,
// 9 nobody). TD/OMS does not record the acceptance; Octo only lets the person
// go on once every check is ticked, and so does this server.
async function readPreTransferChecks(store, connectionId, clientFactory, transferNumber, applicationCode) {
  const found = extractRecords(await queryDatabase(store, connectionId, {
    table: "OMPTT",
    fieldSelections: [{ field: "transferCode", value: transferNumber, operator: "EQ" }],
    pageNumber: 1,
    recordsPerPage: 50,
    returnTotalRecords: true
  }, clientFactory));
  if (found.length === 0) return { checks: [], blocked: false };
  const definitions = extractRecords(await queryDatabase(store, connectionId, {
    table: "OMPTC",
    pageNumber: 1,
    recordsPerPage: 50,
    returnTotalRecords: true
  }, clientFactory));
  const application = applicationCode || found[0]?.applicationCode;
  let role;
  try {
    const system = await tdomsGet(store, connectionId, "OMSINFO", "/system", clientFactory);
    const entry = (system?.applications || []).find((item) => sameText(item.applicationCode, application));
    role = hasValue(entry?.authorizationCode) ? String(entry.authorizationCode).trim() : entry?.isManager ? "3" : entry?.isProgrammer ? "2" : undefined;
  } catch {
    role = undefined;
  }
  const bySequence = new Map();
  for (const row of found) {
    const sequence = Number(row.sequenceNumber);
    if (!bySequence.has(sequence)) bySequence.set(sequence, []);
    bySequence.get(sequence).push(compact({
      objectCode: row.objectCode,
      objectType: row.objectType,
      taskNumber: row.fixNumber,
      relatedTaskNumber: row.relatedFixNumber,
      relatedObjectCode: row.relatedObjectCode,
      relatedObjectType: row.relatedObjectType,
      relatedObjectLibrary: row.relatedObjectLibrary
    }));
  }
  const checks = [...bySequence].map(([sequence, findings]) => {
    const definition = definitions.find((item) => Number(item.sequenceNumber) === sequence) || {};
    const needs = String(definition.authorisationCode ?? "").trim();
    const acceptedBy = { 2: "a programmer or manager", 3: "a manager", 9: "nobody (it blocks the transfer)" }[needs] || "unknown";
    const canAccept = needs === "9" ? false
      : role === undefined || !needs ? null
        : needs === "2" ? ["2", "3"].includes(role)
          : needs === "3" ? role === "3"
            : null;
    return { check: definition.descriptionType || `Check ${sequence}`, sequenceNumber: sequence, acceptedBy, canAccept, findings };
  });
  return { checks, blocked: checks.some((check) => check.canAccept === false) };
}

function sameText(left, right) {
  return String(left ?? "").trim().toUpperCase() === String(right ?? "").trim().toUpperCase();
}

function normalizeTicketActionBody(input) {
  if (!["/link/ticket", "/unlink/ticket"].includes(input.action)) return;
  const kind = input.action === "/unlink/ticket" ? "unlink" : "link";
  const fields = normalizeTicketFields(input.body || {}, kind);
  assertTicketFields(fields, kind);
  input.body = kind === "unlink" ? buildUnlinkTicketBody(fields) : buildLinkTicketBody(fields);
}

function registerTicketTool(server, kind, store, clientFactory) {
  const fieldDocs = kind === "unlink" ? UNLINK_TICKET_FIELDS : LINK_TICKET_FIELDS;
  const name = kind === "unlink" ? "tdoms_task_unlink_ticket" : "tdoms_task_link_ticket";
  const path = kind === "unlink" ? "/unlink/ticket" : "/link/ticket";
  const inputSchema = { connectionId: z.string().optional().describe("Saved connection id. Omit when exactly one connection is configured.") };
  for (const [field, description] of Object.entries(fieldDocs)) {
    inputSchema[field] = z.string().optional().describe(description);
  }
  for (const [alias, target] of Object.entries(TICKET_FIELD_ALIASES)) {
    if (target in fieldDocs && !(alias in inputSchema)) {
      inputSchema[alias] = z.string().optional().describe(`Alias for ${target}.`);
    }
  }
  inputSchema.body = z.record(z.string(), z.unknown()).optional().describe("Optional request fields as an object; named arguments take precedence.");
  inputSchema.confirm = z.boolean().optional().describe("Omit to preview the request; pass true to send it.");

  const description = kind === "unlink"
    ? "Unlink a tracker issue (such as Jira) from a TD/OMS task through OMQRTA/unlink/ticket. Without confirm: true it only previews the request."
    : "Link a TD/OMS task to a tracker issue (such as Jira) through OMQRTA/link/ticket. Skips the post when the link already exists. Without confirm: true it only previews the request. tdoms_plan_workflow with link-task-to-issue can work out productId and the URL form for you.";

  registerAliasTool(server, name, description, inputSchema, async (input) => {
    const connectionId = await resolveConnectionId(store, input.connectionId);
    const { body: rawBody = {}, confirm, connectionId: _ignored, ...named } = input;
    const fields = normalizeTicketFields({ ...rawBody, ...named }, kind);
    assertTicketFields(fields, kind);
    const body = kind === "unlink" ? buildUnlinkTicketBody(fields) : buildLinkTicketBody(fields);
    const execution = { method: "POST", service: "OMQRTA", path };

    const taskRows = await readTaskLinkRows(store, connectionId, clientFactory, fields.applicationCode, fields.taskNumber);
    const existing = findExistingLink(taskRows, fields);
    if (kind === "link" && existing) {
      return result({ ok: true, alreadyLinked: true, posted: false, existing, message: `Task ${fields.applicationCode} ${fields.taskNumber} is already linked to ${fields.urlToItem}.` });
    }
    if (kind === "unlink" && !existing) {
      return result({ ok: false, posted: false, existing: taskRows, message: `Task ${fields.applicationCode} ${fields.taskNumber} has no link to ${fields.urlToItem}.` });
    }
    if (confirm !== true) {
      return result({ ok: true, preview: true, posted: false, execution, body, next: `Review the body, obtain user approval, then call ${name} again with confirm: true.` });
    }
    const response = await tdomsPost(store, connectionId, "OMQRTA", path, body, clientFactory);
    const failure = tdomsFailure(response);
    return result({ ok: !failure, posted: true, execution, body, response, ...(failure ? { error: failure } : {}) });
  });
}

function validateNewObjectActionBody({ action, body = {} }) {
  if (!["/add", "/location"].includes(action)) {
    return;
  }

  const confusingFields = action === "/add" ? {
    fixNumber: "task",
    taskNumber: "task",
    requestNumber: "task",
    objectCode: "newObject",
    objectLibrary: "newObjectLibrary",
    objectAttribute: "newAttribute",
    sourceFile: "newSourceFile",
    sourceLibrary: "newSourceLibrary",
    sourceMember: "newSourceMember",
    sourceAttribute: "newSourceAttribute"
  } : {
    fixNumber: "task",
    taskNumber: "task",
    requestNumber: "task",
    objectCode: "objectType/objectAttribute",
    objectLibrary: "remove objectLibrary",
    sourceFile: "remove sourceFile",
    sourceLibrary: "remove sourceLibrary",
    sourceMember: "remove sourceMember",
    sourceAttribute: "remove sourceAttribute"
  };
  const found = Object.entries(confusingFields)
    .filter(([field]) => Object.prototype.hasOwnProperty.call(body, field))
    .map(([field, replacement]) => replacement ? `${field} -> ${replacement}` : field);

  if (found.length > 0) {
    throw new Error(`OMQRNO ${action} body uses documented NewObjectAPI field names. Replace: ${found.join(", ")}. Prefer tdoms_new_object_create, tdoms_new_source_member_create, or tdoms_new_object_location.`);
  }

  if (action === "/add") {
    const required = ["applicationCode", "task", "environmentCode", "newObject", "newObjectLibrary", "newObjectType", "newAttribute"];
    const missing = required.filter((field) => body[field] === undefined);
    if (missing.length > 0) {
      throw new Error(`OMQRNO /add body is missing required NewObjectAPI fields: ${missing.join(", ")}. Prefer tdoms_new_object_create or tdoms_new_source_member_create.`);
    }
  }

  if (action === "/location") {
    const required = ["applicationCode", "task", "environmentCode", "objectType", "objectAttribute"];
    const missing = required.filter((field) => body[field] === undefined);
    if (missing.length > 0) {
      throw new Error(`OMQRNO /location body is missing required NewObjectAPI fields: ${missing.join(", ")}. Prefer tdoms_new_object_location.`);
    }
  }
}

function registerFamilyTools(server, { store, clientFactory }) {
  const connectionId = z.string().describe("Saved TD/OMS connection id from tdoms_connection_list.");
  const rawBody = z.record(z.string(), z.unknown()).default({}).describe("Request body exactly as documented by TD/OMS REST API.");
  const confirm = z.boolean().optional().describe("Must be true for operations that can change TD/OMS state.");
  const applicationCode = z.string().max(10).describe("TD/OMS application code.");
  const taskNumber = z.string().max(20).describe("TD/OMS task/fix number.");
  const objectCode = z.string().optional().describe("Object or source file code.");
  const objectType = z.string().optional().describe("Object type, such as *PGM, *FILE, *MODULE, or *SRVPGM.");
  const objectLibrary = z.string().optional().describe("Object/source library.");
  const memberCode = z.string().optional().describe("Member/detail name.");
  const transferObject = z.object({
    objectCode: z.string().max(128).describe("TD/OMS object code. For source members this is usually the source file, such as QRPGLESRC."),
    objectType: z.string().max(20).describe("TD/OMS object type, such as *PGM, *FILE, *MODULE, *SRVPGM, or *STMF."),
    memberCode: z.string().default("").describe("Member/detail for source-file objects. Leave blank for object-level transfers."),
    routeCode: z.string().default("").describe("Route code for IFS or routed objects. Leave blank for normal IBM i objects."),
    pathExtensionCode: z.string().default("").describe("Path extension code for IFS objects. Leave blank for normal IBM i objects.")
  });
  const environmentCode = z.string().max(10).describe("TD/OMS environment code for new object workflows, such as DEV.");
  const newObjectTemplate = z.string().optional().describe("Exact TD/OMS new-object template label from tdoms_new_object_location, such as a site-specific RPG program template.");
  const template = z.object({
    templateObjectType: z.string().optional().describe("Template object type, such as *PGM."),
    templateObject: z.string().optional().describe("Template object name."),
    templateObjectLibrary: z.string().optional().describe("Template object library."),
    templateObjectDetail: z.string().optional().describe("Template detail/member, if any.")
  }).optional().describe("Optional TD/OMS template object to copy from.");

  registerAliasTool(server, "tdoms_connection_list", "List locally saved TD/OMS connection profiles.", {}, async () => {
    const connections = await store.listConnections();
    return result({ connections });
  });

  registerAliasTool(server, "tdoms_connection_login", "Login to a saved TD/OMS connection and save the JWT.", { connectionId }, async ({ connectionId }) => {
    const { connection, client, token } = await loginAndSave(store, connectionId, clientFactory);
    const systemInfo = await client.getSystemInfo(token);
    return result({ ok: true, connection: await store.getConnection(connection.id), system: summarizeSystemInfo(systemInfo) });
  });

  registerAliasTool(server, "tdoms_connection_system_info", "Fetch TD/OMS system/application info.", {
    connectionId,
    applications: z.string().optional()
  }, async ({ connectionId, applications }) => {
    const suffix = applications ? `/system?applications=${encodeURIComponent(applications)}` : "/system";
    const systemInfo = await tdomsGet(store, connectionId, "OMSINFO", suffix, clientFactory);
    await store.updateStatus(connectionId, {
      lastStatus: "system-probe-ok",
      lastSystemProbeAt: new Date().toISOString()
    });
    return result({ ok: true, system: summarizeSystemInfo(systemInfo), raw: systemInfo });
  });

  registerAliasTool(server, "tdoms_connection_test", "Login and probe OMSINFO/system for a saved connection.", { connectionId }, async ({ connectionId }) => {
    const { connection, client, token } = await loginAndSave(store, connectionId, clientFactory);
    const systemInfo = await client.getSystemInfo(token);
    await store.updateStatus(connection.id, {
      lastStatus: "system-probe-ok",
      lastSystemProbeAt: new Date().toISOString()
    });
    return result({ ok: true, connection: await store.getConnection(connection.id), system: summarizeSystemInfo(systemInfo) });
  });

  registerAliasTool(server, "tdoms_connection_refresh_token", "Refresh the saved TD/OMS JWT by logging in again.", { connectionId }, async ({ connectionId }) => {
    const { connection, token } = await loginAndSave(store, connectionId, clientFactory);
    return result({ ok: true, connection: await store.getConnection(connection.id), tokenRefreshed: Boolean(token) });
  });

  registerAliasTool(server, "tdoms_connection_license_info", "Fetch OMSINFO/license for a saved connection.", { connectionId }, async ({ connectionId }) => {
    return result({ ok: true, response: await tdomsGet(store, connectionId, "OMSINFO", "/license", clientFactory) });
  });

  registerAliasTool(server, "tdoms_connection_user_context", "Return the locally known TD/OMS user context without secrets.", { connectionId }, async ({ connectionId }) => {
    const connection = await store.getConnection(connectionId);
    if (!connection) {
      throw new Error(`Connection not found: ${connectionId}`);
    }
    return result({ ok: true, user: { connectionId, name: connection.name, username: connection.username, baseUrl: connection.baseUrl } });
  });

  registerAliasTool(server, "tdoms_connection_applications", "List TD/OMS applications visible to the current user.", {
    connectionId,
    applications: z.string().optional()
  }, async ({ connectionId, applications }) => {
    const suffix = applications ? `/system?applications=${encodeURIComponent(applications)}` : "/system";
    const systemInfo = await tdomsGet(store, connectionId, "OMSINFO", suffix, clientFactory);
    return result({ ok: true, applications: summarizeSystemInfo(systemInfo).applications, raw: systemInfo?.applications || [] });
  });

  const queryTools = [
    ["tdoms_task_search", "Search tasks/fixes with richer family naming.", "OMXFix", ["applicationCode", "fixNumber", "shortFixDescription", "programmer", "fixStatus", "release", "pathCode", "expectedStartDate", "expectedCompletionDate"]],
    ["tdoms_task_get", "Get one task/fix by application and task number.", "OMXFix"],
    ["tdoms_task_objects", "List objects/solutions connected to a task.", "OMXSolutionExtended"],
    ["tdoms_task_requests", "List requests linked to a task.", "OMXRequestTaskLink"],
    ["tdoms_task_tickets", "List tracker issue links (Jira and similar) for a task from OMXRequestTaskLink.", LINK_TABLE],
    ["tdoms_task_backlinks", "List tracker issue links for a task from OMXRequestTaskLink.", LINK_TABLE],
    ["tdoms_task_comments", "List comments related to a task when available.", "OMXCommentLink"],
    ["tdoms_task_labels", "List the labels of the site. TD/OMS puts labels on objects, not tasks: use tdoms_label_list with objectCode for one object's labels.", "OMXLabel"],
    ["tdoms_task_transfer_history", "List the transfers of a task (OMFTH, one row per transfer). Object transfer history has no task column.", TASK_TRANSFER_TABLE],
    ["tdoms_task_build_queue", "List build queue rows related to a task.", "OMXCreateObjectMonitorExtended"],
    ["tdoms_task_compile_results", "List compile result rows related to a task.", "OMXCreateObjectMonitorExtended"],
    ["tdoms_request_search", "Search TD/OMS requests.", "OMXRequest"],
    ["tdoms_request_get", "Get one TD/OMS request.", "OMXRequest"],
    ["tdoms_solution_search", "Search TD/OMS solutions/connected objects.", "OMXSolutionExtended"],
    ["tdoms_solution_get", "Get one TD/OMS solution/connected object.", "OMXSolutionExtended"],
    ["tdoms_solution_compile_overrides", "List compile overrides (create commands, OMCOB) for an object. Filter by objectCode and objectType; the table has no task column.", COMPILE_OVERRIDE_TABLE],
    ["tdoms_solution_transfer_history", "List transfer history for a solution's object. Filter by objectCode and objectType; with only a task it lists the task's transfers.", "OMXObjectTransferHistory"],
    ["tdoms_solution_build_queue", "List build queue rows for a solution.", "OMXCreateObjectMonitorExtended"],
    ["tdoms_solution_compile_results", "List compile results for a solution.", "OMXCreateObjectMonitorExtended"],
    ["tdoms_object_search", "Search TD/OMS objects/components.", "OMXObjectExtended"],
    ["tdoms_object_get", "Get object/component rows.", "OMXObjectExtended"],
    ["tdoms_object_details", "Get object/member detail rows.", "OMXObjectDetailExtended"],
    ["tdoms_object_members", "List object members/details.", "OMXObjectDetailExtended"],
    ["tdoms_object_transfer_history", "List the transfer history of an object. Filter by objectCode and objectType; with only a task it lists the task's transfers.", "OMXObjectTransferHistory"],
    ["tdoms_object_version_conflicts", "List object version conflicts.", "OMXObjectVersionConflict"],
    ["tdoms_branch_search", "Search TD/OMS branches.", "OMXTransferPath"],
    ["tdoms_branch_get", "Get TD/OMS branch rows.", "OMXTransferPath"],
    ["tdoms_branch_tasks", "List tasks assigned to a branch/path.", "OMXFixExtended"],
    ["tdoms_branch_solutions", "List solutions connected to branch tasks.", "OMXSolutionExtended"],
    ["tdoms_connection_list_get", "Get connection-list rows.", CONNECTION_LIST_TABLE],
    ["tdoms_connection_list_entries", "List connection-list entries (OMSCLV1). Filter with fieldSelections on connectionListCode, the signed-in user's profile.", CONNECTION_LIST_TABLE],
    ["tdoms_build_queue_list", "List build queue entries.", "OMXCreateObjectMonitorExtended"],
    ["tdoms_build_queue_for_task", "List build queue entries for a task.", "OMXCreateObjectMonitorExtended"],
    ["tdoms_build_queue_for_solution", "List build queue entries for a solution.", "OMXCreateObjectMonitorExtended"],
    ["tdoms_build_queue_for_object", "List build queue entries for an object.", "OMXCreateObjectMonitorExtended"],
    ["tdoms_compile_results", "List compile results.", "OMXCreateObjectMonitorExtended"],
    ["tdoms_compile_errors", "List compile errors/diagnostics where available.", "OMXCreateObjectMonitorExtended"],
    ["tdoms_transfer_history", "List transfer history.", "OMXObjectTransferHistory"],
    ["tdoms_managed_deployment_list", "List managed deployments.", "OMXManagedDeploymentExtended"],
    ["tdoms_remote_job_list", "List remote jobs.", "OMXRemoteJobMonitorExtended"],
    ["tdoms_remote_job_get", "Get remote job rows.", "OMXRemoteJobMonitorExtended"],
    ["tdoms_comment_list", "List comments. With an application, task or object it lists the comment headers (OMXCommentLink: who, when, short text, commentID); without, the comment text lines (OMXComment) - filter those with fieldSelections on commentID.", "OMXComment"],
    ["tdoms_label_list", "List labels (OMLAB). With objectCode it lists the label links of that object (OMLBO: labelID per object).", "OMLAB"],
    ["tdoms_user_option_list", "List user options.", "OMXUserOption"],
    ["tdoms_dashboard_list", "List dashboard definitions.", "OMDSH"],
    ["tdoms_dashboard_missing_source", "Run/query missing-source dashboard data when represented in tables.", "OMXObjectExtended"],
    ["tdoms_dashboard_problem_transfers", "Run/query problematic transfer dashboard data when represented in tables.", "OMXObjectTransferHistory"],
    ["tdoms_tracker_search", "Search tracker/request-task style records.", "OMXRequestTaskLink"],
    ["tdoms_tracker_get", "Get tracker/request-task style records.", "OMXRequestTaskLink"],
    ["tdoms_admin_data_dictionary", "Query the TD/OMS data dictionary.", "OMXDataDictionary"],
    ["tdoms_admin_table_fields", "Query fields for a TD/OMS table from the data dictionary.", "OMXDataDictionary"],
    ["tdoms_admin_saved_searches", "List reusable saved search rows when available.", "OMXStoredSearchTerm"],
    ["tdoms_admin_saved_search_run", "Run a reusable saved search by querying stored search metadata.", "OMXStoredSearchTerm"]
  ];

  registerAliasTool(server, "tdoms_task_log_history", "List the TD/OMS jobs logged for a task (transfers, compiles) through OMQRLH/getLogHistory, newest first. Read one job's messages with tdoms_log_messages.", {
    connectionId,
    applicationCode,
    taskNumber: z.string().optional(),
    requestNumber: z.string().optional(),
    jobName: z.string().optional(),
    jobNumber: z.union([z.string(), z.number()]).optional(),
    user: z.string().optional().describe("User profile that ran the job."),
    startDate: z.string().optional(),
    startTime: z.string().optional(),
    pageNumber: z.number().int().min(1).default(1),
    recordsPerPage: z.number().int().min(1).max(50).default(25)
  }, async (input) => {
    const body = logHistoryBody(input);
    const response = await tdomsPost(store, input.connectionId, "OMQRLH", "/getLogHistory", body, clientFactory);
    const failure = tdomsFailure(response);
    return result({ ok: !failure, ...(failure ? { error: failure } : {}), total: response?.totalRecords, jobs: response?.jobLogsHistory || [], body });
  });

  for (const [name, description, table, returnFields] of queryTools) {
    registerDatabaseTool(server, { name, description, table, returnFields, store, clientFactory });
  }

  registerAliasTool(server, "tdoms_task_details", "Fetch a task plus common extension-like related data in one read-only call.", {
    connectionId,
    applicationCode,
    taskNumber
  }, async (input) => result({
    ok: true,
    task: await safeQuery(store, input.connectionId, taskQuery("OMXFixExtended", input), clientFactory),
    objects: await safeQuery(store, input.connectionId, taskQuery("OMXSolutionExtended", input), clientFactory),
    requests: await safeQuery(store, input.connectionId, taskQuery(LINK_TABLE, input), clientFactory),
    tickets: await safeQuery(store, input.connectionId, taskQuery(LINK_TABLE, input), clientFactory),
    comments: await safeQuery(store, input.connectionId, taskQuery("OMXCommentLink", input), clientFactory),
    labels: await safeQuery(store, input.connectionId, { table: "OMXLabel", pageNumber: 1, recordsPerPage: 50, returnTotalRecords: true }, clientFactory),
    transferHistory: await safeQuery(store, input.connectionId, taskQuery("OMFTH", input), clientFactory),
    buildQueue: await safeQuery(store, input.connectionId, taskQuery("OMXCreateObjectMonitorExtended", input), clientFactory),
    compileResults: await safeQuery(store, input.connectionId, taskQuery("OMXCreateObjectMonitorExtended", input), clientFactory)
  }));

  registerAliasTool(server, "tdoms_request_details", "Fetch request plus linked tasks in one read-only call.", {
    connectionId,
    applicationCode,
    requestNumber: z.string()
  }, async (input) => result({
    ok: true,
    request: await safeQuery(store, input.connectionId, requestQuery("OMXRequest", input), clientFactory),
    tasks: await safeQuery(store, input.connectionId, requestQuery("OMXRequestTaskLink", input), clientFactory)
  }));

  registerAliasTool(server, "tdoms_solution_details", "Fetch solution plus object details, transfer history, queue, and compile results.", {
    connectionId,
    applicationCode,
    taskNumber,
    objectCode,
    objectType,
    objectLibrary,
    memberCode
  }, async (input) => result({
    ok: true,
    solution: await safeQuery(store, input.connectionId, objectQuery("OMXSolutionExtended", input), clientFactory),
    objectDetails: await safeQuery(store, input.connectionId, objectQuery("OMXObjectDetailExtended", input), clientFactory),
    transferHistory: await safeQuery(store, input.connectionId, objectQuery("OMXObjectTransferHistory", input), clientFactory),
    buildQueue: await safeQuery(store, input.connectionId, objectQuery("OMXCreateObjectMonitorExtended", input), clientFactory),
    compileResults: await safeQuery(store, input.connectionId, objectQuery("OMXCreateObjectMonitorExtended", input), clientFactory)
  }));

  const actionTools = [
    ["tdoms_task_change", "Change a task through OMQRTA/change.", "OMQRTA", "/change"],
    ["tdoms_task_complete", "Complete a task through OMQRTA/complete.", "OMQRTA", "/complete"],
    ["tdoms_task_copy", "Copy a task through OMQRTA/copy.", "OMQRTA", "/copy"],
    ["tdoms_task_delete", "Delete a task through OMQRTA/delete.", "OMQRTA", "/delete"],
    ["tdoms_task_status", "Recalculate task status through OMQRTA/status.", "OMQRTA", "/status"],
    ["tdoms_task_ratify", "Ratify a task through OMQRTA/ratify.", "OMQRTA", "/ratify"],
    ["tdoms_task_link_request", "Link a request to a task through OMQRTA/link/request.", "OMQRTA", "/link/request"],
    ["tdoms_task_unlink_request", "Unlink a request from a task through OMQRTA/unlink/request.", "OMQRTA", "/unlink/request"],
    ["tdoms_request_create", "Create a request through OMQRRE/add.", "OMQRRE", "/add"],
    ["tdoms_request_change", "Change a request through OMQRRE/change.", "OMQRRE", "/change"],
    ["tdoms_request_complete", "Complete a request through OMQRRE/complete.", "OMQRRE", "/complete"],
    ["tdoms_request_copy", "Copy a request through OMQRRE/copy.", "OMQRRE", "/copy"],
    ["tdoms_request_delete", "Delete a request through OMQRRE/delete.", "OMQRRE", "/delete"],
    ["tdoms_request_connect_task", "Connect a request/task through OMQRRE/connect.", "OMQRRE", "/connect"],
    ["tdoms_request_disconnect_task", "Disconnect a request/task through OMQRRE/disconnect.", "OMQRRE", "/disconnect"],
    ["tdoms_request_rename", "Rename a request through OMQRRE/rename.", "OMQRRE", "/rename"],
    ["tdoms_request_ratify", "Ratify a request through OMQRRE/ratify.", "OMQRRE", "/ratify"],
    ["tdoms_object_add", "Add an object/component through OMQROB/add.", "OMQROB", "/add"],
    ["tdoms_object_change", "Change an object/component through OMQROB/change.", "OMQROB", "/change"],
    ["tdoms_object_delete", "Delete an object/component through OMQROB/delete.", "OMQROB", "/delete"],
    ["tdoms_object_refill", "Refill an object/component through OMQROB/refill.", "OMQROB", "/refill"],
    ["tdoms_object_close", "Close an object/component through OMQROB/close.", "OMQROB", "/close"],
    ["tdoms_component_change_member_attributes", "Change member attributes through the object change endpoint.", "OMQROB", "/change"],
    ["tdoms_connection_list_change", "Change a connection-list entry through OMQRCL/change.", "OMQRCL", "/change"],
    ["tdoms_connection_list_delete", "Delete a connection-list entry through OMQRCL/delete.", "OMQRCL", "/delete"],
    ["tdoms_connection_list_clear", "Clear connection-list entries through OMQRCL/delete using a caller-provided body.", "OMQRCL", "/delete"],
    ["tdoms_compile_override_add", "Add a compile override through OMQRCO/add.", "OMQRCO", "/add"],
    ["tdoms_compile_override_change", "Change a compile override through OMQRCO/change.", "OMQRCO", "/change"],
    ["tdoms_compile_override_delete", "Delete a compile override through OMQRCO/delete.", "OMQRCO", "/delete"],
    ["tdoms_compile_override_authorize", "Authorize a compile override through OMQRCO/authorize.", "OMQRCO", "/authorize"],
    ["tdoms_managed_deployment_schedule", "Schedule a managed deployment through OMQRMD/schedule.", "OMQRMD", "/schedule"],
    ["tdoms_managed_deployment_hold", "Hold a managed deployment through OMQRMD/hold.", "OMQRMD", "/hold"],
    ["tdoms_managed_deployment_release", "Release a managed deployment through OMQRMD/release.", "OMQRMD", "/release"],
    ["tdoms_managed_deployment_close", "Close a managed deployment through OMQRMD/close.", "OMQRMD", "/close"],
    ["tdoms_branch_create", "Create a branch through OMQRBR/add.", "OMQRBR", "/add"],
    ["tdoms_branch_change", "Change a branch through OMQRBR/change.", "OMQRBR", "/change"],
    ["tdoms_branch_status", "Recalculate branch status through OMQRBR/status.", "OMQRBR", "/status"],
    ["tdoms_branch_delete", "Delete a branch through OMQRBR/delete.", "OMQRBR", "/delete"],
    ["tdoms_branch_stash", "Stash a branch through OMQRBR/stash.", "OMQRBR", "/stash"],
    ["tdoms_branch_restore", "Restore a branch through OMQRBR/restore.", "OMQRBR", "/restore"],
    ["tdoms_branch_purge", "Purge a stashed branch through OMQRBR/purge.", "OMQRBR", "/purge"],
    ["tdoms_comment_add", "Add a comment through OMQRCM/add.", "OMQRCM", "/add"],
    ["tdoms_comment_change", "Change a comment through OMQRCM/change.", "OMQRCM", "/change"],
    ["tdoms_comment_reply", "Reply to a comment through OMQRCM/reply.", "OMQRCM", "/reply"],
    ["tdoms_comment_delete", "Delete a comment through OMQRCM/delete.", "OMQRCM", "/delete"],
    ["tdoms_label_add", "Add a label through OMQRLB/add.", "OMQRLB", "/add"],
    ["tdoms_label_change", "Change a label through OMQRLB/change.", "OMQRLB", "/change"],
    ["tdoms_label_delete", "Delete a label through OMQRLB/delete.", "OMQRLB", "/delete"],
    ["tdoms_label_apply", "Apply a label through OMQRLB/label.", "OMQRLB", "/label"],
    ["tdoms_label_remove", "Remove a label through OMQRLB/unlabel.", "OMQRLB", "/unlabel"],
    ["tdoms_user_option_execute", "Execute a TD/OMS user option through OMQRUO/execute.", "OMQRUO", "/execute"],
    ["tdoms_admin_saved_search_save", "Save/update reusable search metadata with a caller-provided endpoint body.", "OMRDBA", "/get"],
    ["tdoms_admin_call_program_request", "Call OMRPGM/callRequest. Advanced and always requires confirmation.", "OMRPGM", "/callRequest"]
  ];

  for (const [name, description, service, path] of actionTools) {
    registerEndpointTool(server, { name, description, service, path, store, clientFactory, confirm: true });
  }

  registerTicketTool(server, "link", store, clientFactory);
  registerSolutionTools(server, store, clientFactory);
  registerTicketTool(server, "unlink", store, clientFactory);

  const readEndpointTools = [
    ["tdoms_source_get", "Read source through OMRSRC/source/get.", "OMRSRC", "/source/get"],
    ["tdoms_object_relations", "Read object relations through OMQROB/objectRelation.", "OMQROB", "/objectRelation"],
    ["tdoms_object_job_relations", "Read object job relations through OMQROB/jobRelation.", "OMQROB", "/jobRelation"],
    ["tdoms_compile_event_raw_records", "Fetch raw compile event records through OMQREV/getRawRecords.", "OMQREV", "/getRawRecords"],
    ["tdoms_compile_event_parse", "Parse compile event records through OMQREV/parseEvent.", "OMQREV", "/parseEvent"],
    ["tdoms_transfer_targets", "Select transfer targets through OMQRTO/select. Some TD/OMS configurations may treat this as a preparatory action.", "OMQRTO", "/select"],
    ["tdoms_transfer_progress", "Fetch transfer progress through OMQRTO/progress.", "OMQRTO", "/progress"],
    ["tdoms_log_history", "Fetch log history through OMQRLH/getLogHistory.", "OMQRLH", "/getLogHistory"],
    ["tdoms_log_messages", "List log messages through OMQRLH/listMessages.", "OMQRLH", "/listMessages"],
    ["tdoms_log_message_get", "Get one log message through OMQRLH/getMessage.", "OMQRLH", "/getMessage"],
    ["tdoms_spool_list", "List spool files through OMQRSF/list.", "OMQRSF", "/list"],
    ["tdoms_spool_fetch", "Fetch a spool file through OMQRSF/fetch.", "OMQRSF", "/fetch"],
    ["tdoms_analysis_impact", "Fetch impact analysis through OMQRIA/ref-style endpoint. Use path for dynamic object path.", "OMQRIA", "", "GET"],
    ["tdoms_analysis_dependency_graph", "Fetch dependency graph data through OMQRIA/ref-style endpoint. Use path for dynamic object path.", "OMQRIA", "", "GET"],
    ["tdoms_dashboard_execute", "Execute a dashboard query through OMRDASH/dashboard/execute/query.", "OMRDASH", "/dashboard/execute/query"],
    ["tdoms_kanban_boards", "Query TD/OMS board-like data through OMRDBA/get with a caller-provided body.", "OMRDBA", "/get"],
    ["tdoms_kanban_cards", "Query TD/OMS card-like task data through OMRDBA/get with a caller-provided body.", "OMRDBA", "/get"]
  ];

  for (const [name, description, service, path, method] of readEndpointTools) {
    registerEndpointTool(server, {
      name,
      description,
      service,
      path,
      store,
      clientFactory,
      confirm: false,
      allowPathOverride: service === "OMQRIA",
      method
    });
  }

  registerAliasTool(server, "tdoms_transfer_select_targets", "Discover valid TD/OMS transfer targets through OMQRTO/select using the documented transfer schema. This is the first step for checkout, promote, copy, or move.", {
    connectionId,
    action: z.enum(["Checkout", "Promote", "Copy", "Move"]).default("Checkout"),
    application: applicationCode.describe("TD/OMS application code. OMQRTO calls this field application, not applicationCode."),
    taskNumber,
    fromEnvironment: z.string().default(" ").describe("Environment to transfer from, such as *PRD, UAT, *ACC, or blank to let TD/OMS resolve defaults."),
    objectList: z.array(transferObject).default([]).describe("Objects to select. Leave empty to select all eligible task objects.")
  }, async (input) => {
    const body = compact({
      action: input.action,
      taskNumber: input.taskNumber,
      application: input.application,
      fromEnvironment: input.fromEnvironment,
      objectList: input.objectList
    });
    const response = await tdomsPost(store, input.connectionId, "OMQRTO", "/select", body, clientFactory);
    return result({ ok: true, response, body, next: "Choose a target from response.targets, then call tdoms_transfer_prepare with fromEnvironment, toEnvironment, and the same objects." });
  });

  registerAliasTool(server, "tdoms_transfer_prepare", "Prepare a TD/OMS transfer through OMQRTO/prepare after selecting a target. Requires confirm: true.", {
    connectionId,
    action: z.enum(["Copy", "Move"]).default("Copy").describe("Use Copy for normal checkout/promote style transfers unless TD/OMS specifically requires Move."),
    application: applicationCode.describe("TD/OMS application code. OMQRTO calls this field application, not applicationCode."),
    taskNumber,
    fromEnvironment: z.string().describe("Source environment chosen from tdoms_transfer_select_targets."),
    toEnvironment: z.string().describe("Target environment chosen from tdoms_transfer_select_targets."),
    objects: z.array(transferObject).default([]).describe("Objects to transfer. Leave empty for task-level transfer."),
    targetSubEnvironments: z.array(z.number()).default([]),
    confirmation: z.boolean().default(true).describe("TD/OMS pre-transfer confirmation flag."),
    confirm
  }, async (input) => {
    requireConfirmation(input.confirm, "prepare TD/OMS transfer");
    const body = compact({
      action: input.action,
      application: input.application,
      taskNumber: input.taskNumber,
      fromEnvironment: input.fromEnvironment,
      toEnvironment: input.toEnvironment,
      objects: input.objects,
      targetSubEnvironments: input.targetSubEnvironments,
      confirmation: input.confirmation
    });
    let response;
    try {
      response = await tdomsPost(store, input.connectionId, "OMQRTO", "/prepare", body, clientFactory);
    } catch (error) {
      // 409 is not a failure: the transfer is prepared, and TD/OMS found
      // pre-transfer checks the person has to accept first.
      if (error?.statusCode !== 409 || !hasValue(error.body?.transferNumber)) throw error;
      const checks = await readPreTransferChecks(store, input.connectionId, clientFactory, error.body.transferNumber, input.application);
      return result({
        ok: true,
        prepared: true,
        needsDecision: true,
        transferNumber: error.body.transferNumber,
        preTransferChecks: checks,
        response: error.body,
        body,
        next: checks.blocked
          ? "The transfer is prepared but cannot run: at least one pre-transfer check is not the person's to accept (see preTransferChecks). Tell them which check and who can accept it. Cancel with tdoms_transfer_cancel if it will not be used."
          : "The transfer is prepared. Show the person each pre-transfer check and what it found, and ask whether to go on. On their yes, call tdoms_transfer_execute_number with this transferNumber, confirmChecks: true and confirm: true."
      });
    }
    return result({ ok: true, response, body, next: "If prepare returns a transferNumber, call tdoms_transfer_execute_number. If it returns warnings/conflicts, inspect them before executing." });
  });

  registerAliasTool(server, "tdoms_transfer_execute_number", "Execute a prepared TD/OMS transfer through OMQRTO/execute using a transferNumber. Requires confirm: true. When the transfer has pre-transfer checks, the person must accept them first: pass confirmChecks: true only after they did.", {
    connectionId,
    transferNumber: z.string().max(20),
    schedules: z.array(z.record(z.string(), z.unknown())).default([]),
    confirmChecks: z.boolean().optional().describe("true once the person accepted the transfer's pre-transfer checks."),
    confirm
  }, async (input) => {
    requireConfirmation(input.confirm, "execute TD/OMS transfer");
    const body = compact({
      transferNumber: input.transferNumber,
      schedules: input.schedules
    });
    let checks;
    try {
      checks = await readPreTransferChecks(store, input.connectionId, clientFactory, input.transferNumber);
    } catch {
      checks = undefined;
    }
    if (checks?.checks.length && (checks.blocked || input.confirmChecks !== true)) {
      return result({
        ok: false,
        posted: false,
        needsDecision: true,
        transferNumber: input.transferNumber,
        preTransferChecks: checks,
        next: checks.blocked
          ? "Not executed: a pre-transfer check is not the person's to accept. Tell them which check and who can accept it."
          : "Not executed: this transfer has pre-transfer checks. Show them to the person, and on their yes call again with confirmChecks: true."
      });
    }
    const response = await tdomsPost(store, input.connectionId, "OMQRTO", "/execute", body, clientFactory);
    return result({ ok: true, response, body, next: "Call tdoms_transfer_progress_number with the transferNumber or returned job to monitor completion." });
  });

  registerAliasTool(server, "tdoms_transfer_progress_number", "Check TD/OMS transfer progress through OMQRTO/progress using a transferNumber and optional job object.", {
    connectionId,
    transferNumber: z.string().max(20).optional(),
    job: z.record(z.string(), z.unknown()).optional()
  }, async (input) => {
    const body = compact({
      transferNumber: input.transferNumber,
      job: input.job
    });
    const response = await tdomsPost(store, input.connectionId, "OMQRTO", "/progress", body, clientFactory);
    return result({ ok: true, response, body });
  });

  registerAliasTool(server, "tdoms_new_object_location", "Get TD/OMS new-object location/template defaults through OMQRNO/location. Use this before creating a new object so the exact environment/template values match the site.", {
    connectionId,
    applicationCode,
    task: taskNumber.describe("TD/OMS task/fix number. OMQRNO calls this field task, not taskNumber or fixNumber."),
    environmentCode,
    objectType: z.string().describe("Object type for the new object, such as *PGM, *FILE, *MODULE, or *SRVPGM."),
    objectAttribute: z.string().describe("Object attribute for the new object, such as RPGLE, SQLRPGLE, PF, or LF.")
  }, async (input) => {
    const response = await tdomsPost(store, input.connectionId, "OMQRNO", "/location", {
      applicationCode: input.applicationCode,
      environmentCode: input.environmentCode,
      task: input.task,
      objectType: input.objectType,
      objectAttribute: input.objectAttribute
    }, clientFactory);
    return result({ ok: true, response });
  });

  registerAliasTool(server, "tdoms_new_object_create", "Create a new TD/OMS object through OMQRNO/add with the documented lower-camel field names. Requires confirm: true.", {
    connectionId,
    applicationCode,
    task: taskNumber.describe("TD/OMS task/fix number. OMQRNO/add requires task, not fixNumber or taskNumber."),
    environmentCode,
    copyObject: z.enum(["0", "1"]).default("0").describe("Use 1 when creating by copying a template object; otherwise 0."),
    template,
    newObjectTemplate,
    newObject: z.string().max(128).describe("New object name, such as DEMOSRC."),
    newObjectLibrary: z.string().max(128).describe("Target object library."),
    newObjectType: z.string().describe("New object type, such as *PGM, *FILE, *MODULE, or *SRVPGM."),
    newDetail: z.string().default("").describe("Object detail/member. Usually blank for a new program object."),
    newDescription: z.string().default("").describe("New object description."),
    newAttribute: z.string().describe("New object attribute, such as RPGLE or SQLRPGLE."),
    newSourceFile: z.string().optional().describe("Source file for source-backed objects, such as QRPGLESRC."),
    newSourceLibrary: z.string().optional().describe("Source library for source-backed objects."),
    newSourceMember: z.string().optional().describe("Source member for source-backed objects."),
    newSourceAttribute: z.string().optional().describe("Source member attribute, such as RPGLE or SQLRPGLE."),
    temporaryOrVirtualObject: z.enum(["0", "1"]).default("0").describe("Use 1 only for temporary/virtual TD/OMS objects."),
    confirm
  }, async (input) => {
    requireConfirmation(input.confirm, "create TD/OMS new object");
    if (sameText(input.newObjectType, "*DTAARA")) {
      // OMQRNO/add treats every object as source-backed and refuses a data
      // area with OMQ1047 "new source member can not be blanks".
      throw new Error("A data area is created with tdoms_data_area_create (applicationCode, taskNumber, environment, dataArea, library, type, length, initialValue, description), not with tdoms_new_object_create.");
    }
    const body = compact({
      applicationCode: input.applicationCode,
      task: input.task,
      environmentCode: input.environmentCode,
      copyObject: input.copyObject ?? "0",
      template: input.template,
      newObjectTemplate: input.newObjectTemplate,
      newObject: input.newObject,
      newObjectLibrary: input.newObjectLibrary,
      newObjectType: input.newObjectType,
      newDetail: input.newDetail ?? "",
      newDescription: input.newDescription ?? "",
      newAttribute: input.newAttribute,
      newSourceFile: input.newSourceFile,
      newSourceLibrary: input.newSourceLibrary,
      newSourceMember: input.newSourceMember,
      newSourceAttribute: input.newSourceAttribute,
      temporaryOrVirtualObject: input.temporaryOrVirtualObject ?? "0"
    });
    const response = await tdomsPost(store, input.connectionId, "OMQRNO", "/add", body, clientFactory);
    return result({ ok: true, response, body });
  });

  registerAliasTool(server, "tdoms_new_source_member_create", "Create a new source member/detail in an existing source file through OMQRNO/add. Requires confirm: true.", {
    connectionId,
    applicationCode,
    task: taskNumber.describe("TD/OMS task/fix number. OMQRNO/add requires task, not fixNumber or taskNumber."),
    environmentCode,
    newObject: z.string().max(128).describe("Source file object, such as QRPGLESRC or QSQLTABLES."),
    newObjectLibrary: z.string().max(128).describe("Library that contains the source file."),
    newDetail: z.string().max(128).describe("New source member/detail name."),
    newDescription: z.string().default("").describe("New member description."),
    newAttribute: z.string().describe("New member/source attribute, such as RPGLE or SQL."),
    newObjectTemplate,
    newObjectType: z.string().default("*FILE").describe("Official OMQRNO new-member shape uses *FILE for the source file object."),
    copyObject: z.enum(["0", "1"]).default("0"),
    temporaryOrVirtualObject: z.enum(["0", "1"]).default("0"),
    confirm
  }, async (input) => {
    requireConfirmation(input.confirm, "create TD/OMS new source member");
    const body = compact({
      applicationCode: input.applicationCode,
      task: input.task,
      environmentCode: input.environmentCode,
      copyObject: input.copyObject ?? "0",
      newObjectTemplate: input.newObjectTemplate,
      newObject: input.newObject,
      newObjectLibrary: input.newObjectLibrary,
      newObjectType: input.newObjectType ?? "*FILE",
      newDetail: input.newDetail,
      newDescription: input.newDescription ?? "",
      newAttribute: input.newAttribute,
      temporaryOrVirtualObject: input.temporaryOrVirtualObject ?? "0"
    });
    const response = await tdomsPost(store, input.connectionId, "OMQRNO", "/add", body, clientFactory);
    return result({ ok: true, response, body });
  });

  const mutatingEndpointTools = [
    ["tdoms_source_save_object", "Save object source through OMRSRC/object/save.", "OMRSRC", "/object/save"],
    ["tdoms_ifs_save", "Save IFS source through OMRSRC/object/save with IFS fields in the body.", "OMRSRC", "/object/save"],
    ["tdoms_transfer_select", "Run transfer select through OMQRTO/select.", "OMQRTO", "/select"],
    ["tdoms_transfer_prepare", "Run transfer prepare through OMQRTO/prepare.", "OMQRTO", "/prepare"],
    ["tdoms_transfer_execute", "Run transfer execute through OMQRTO/execute.", "OMQRTO", "/execute"],
    ["tdoms_transfer_cancel", "Cancel transfer through OMQRTO/cancel.", "OMQRTO", "/cancel"],
    ["tdoms_transfer_hold_job", "Execute transfer with hold-job semantics using a caller-provided body.", "OMQRTO", "/execute"],
    ["tdoms_transfer_move", "Run move transfer using caller-provided transfer body.", "OMQRTO", "/execute"],
    ["tdoms_transfer_copy", "Run copy transfer using caller-provided transfer body.", "OMQRTO", "/execute"],
    ["tdoms_spool_delete", "Delete a spool file through OMQRSF/delete.", "OMQRSF", "/delete"],
    ["tdoms_remote_job_close", "Close a remote job through OMQRRJ/close.", "OMQRRJ", "/close"],
    ["tdoms_remote_job_reopen", "Reopen a remote job through OMQRRJ/reopen.", "OMQRRJ", "/reopen"],
    ["tdoms_kanban_move_card", "Move a Kanban card by changing task/request status using a caller-provided body.", "OMQRTA", "/status"]
  ];

  for (const [name, description, service, path] of mutatingEndpointTools) {
    registerEndpointTool(server, { name, description, service, path, store, clientFactory, confirm: true });
  }

  registerAliasTool(server, "tdoms_source_read_object", "Read object/member source through OMRSRC/object/get.", {
    connectionId,
    applicationCode: applicationCode.optional(),
    taskNumber: taskNumber.optional(),
    path: z.string().optional(),
    objectCode,
    objectType,
    objectLibrary,
    memberCode,
    pageNumber: z.number().int().min(0).default(1)
  }, async (input) => {
    const response = await tdomsPost(store, input.connectionId, "OMRSRC", "/object/get", compact({
      applicationCode: input.applicationCode,
      taskNumber: input.taskNumber,
      path: input.path,
      objectCode: input.objectCode,
      objectType: input.objectType,
      objectLibrary: input.objectLibrary,
      memberCode: input.memberCode,
      pageNumber: input.pageNumber
    }), clientFactory);
    return result({ ok: true, response, sourceTextUtf8: decodeBase64Text(response?.sourceCode), sourceCodeBase64: response?.sourceCode });
  });

  registerAliasTool(server, "tdoms_ifs_search", "Search IFS objects/components through OMXObjectExtended.", {
    connectionId,
    applicationCode: applicationCode.optional(),
    ifsPath: z.string().optional(),
    pageNumber: z.number().int().min(1).default(1),
    recordsPerPage: z.number().int().min(1).max(50).default(25)
  }, async (input) => {
    const fieldSelections = compactArray([
      input.applicationCode && { field: "applicationCode", value: input.applicationCode, operator: "EQ" },
      { field: "objectClass", value: "B", operator: "EQ" },
      input.ifsPath && { field: "iFSObjectCode", value: input.ifsPath, operator: "CONTAINS", ignoreCase: true }
    ]);
    const response = await queryDatabase(store, input.connectionId, {
      table: "OMXObjectExtended",
      fieldSelections,
      pageNumber: input.pageNumber,
      recordsPerPage: input.recordsPerPage,
      returnTotalRecords: true
    }, clientFactory);
    return result({ ok: true, response });
  });

  registerAliasTool(server, "tdoms_ifs_read", "Read IFS source through OMRSRC/object/get using path/IFS body fields.", {
    connectionId,
    body: rawBody
  }, async (input) => {
    const response = await tdomsPost(store, input.connectionId, "OMRSRC", "/object/get", input.body, clientFactory);
    return result({ ok: true, response, sourceTextUtf8: decodeBase64Text(response?.sourceCode), sourceCodeBase64: response?.sourceCode });
  });

  for (const name of ["tdoms_source_history", "tdoms_source_revision", "tdoms_source_includes", "tdoms_component_editor_get"]) {
    registerDatabaseTool(server, {
      name,
      description: `${name.replaceAll("_", " ")} through TD/OMS database discovery tables.`,
      table: name === "tdoms_component_editor_get" ? "OMXObjectExtended" : "OMXObjectTransferHistory",
      store,
      clientFactory
    });
  }

  registerDiffTool(server, "tdoms_source_diff", "Diff two plain source strings.");
  registerSourceCompareTool(server, "tdoms_source_compare", "Compare two TD/OMS source bodies by reading both and returning a simple line diff.", store, clientFactory);
  registerSourceCompareTool(server, "tdoms_source_compare_production", "Compare current source to a production/revision source body.", store, clientFactory);
  registerSourceCompareTool(server, "tdoms_source_compare_revision", "Compare current source to another revision source body.", store, clientFactory);
  registerSourceCompareTool(server, "tdoms_ifs_compare", "Compare two IFS source bodies.", store, clientFactory);

  for (const name of ["tdoms_compile_task", "tdoms_compile_solution", "tdoms_compile_object"]) {
    registerAliasTool(server, name, "Queue and optionally release compile work. Requires confirm: true.", {
      connectionId,
      applicationCode,
      taskNumber,
      objectCode,
      objectType,
      objectLibrary,
      detail: z.string().optional(),
      release: z.boolean().default(false),
      confirm
    }, async (input) => {
      requireConfirmation(input.confirm, name);
      const queue = await tdomsPost(store, input.connectionId, "OMQRSQ", "/queue", compileQueueBody(input), clientFactory);
      const releaseResponse = input.release
        ? await tdomsPost(store, input.connectionId, "OMQRSQ", "/release", compileQueueBody(input), clientFactory)
        : undefined;
      return result({ ok: true, queue, release: releaseResponse });
    });
  }

  registerAliasTool(server, "tdoms_compile_and_check", "Queue, release, and optionally parse IBM i compile events for a TD/OMS object in one workflow. Use this instead of asking the user to manually paste compile errors. Requires confirm: true.", {
    connectionId,
    applicationCode,
    taskNumber,
    objectCode,
    objectType,
    objectLibrary,
    detail: z.string().optional(),
    parseEvents: z.boolean().default(true),
    eventLibrary: z.string().optional().describe("Library that contains the EVENTF/source member. Defaults to objectLibrary."),
    eventMember: z.string().optional().describe("Member name for compile event parsing. Defaults to detail, then objectCode."),
    confirm
  }, async (input) => {
    requireConfirmation(input.confirm, "compile and check TD/OMS object");
    const body = compileQueueBody(input);
    const queue = await tdomsPost(store, input.connectionId, "OMQRSQ", "/queue", body, clientFactory);
    const release = await tdomsPost(store, input.connectionId, "OMQRSQ", "/release", body, clientFactory);
    const eventLibraryValue = input.eventLibrary || input.objectLibrary;
    const eventMemberValue = input.eventMember || input.detail || input.objectCode;
    const events = input.parseEvents && eventLibraryValue && eventMemberValue
      ? await tdomsPost(store, input.connectionId, "OMQREV", "/parseEvent", { library: eventLibraryValue, memberName: eventMemberValue }, clientFactory)
      : undefined;
    return result({
      ok: true,
      queue,
      release,
      events,
      eventSummary: summarizeCompileEvents(events),
      body
    });
  });

  for (const name of ["tdoms_checkout_task", "tdoms_checkout_solution", "tdoms_checkout_object", "tdoms_promote_task", "tdoms_promote_solution", "tdoms_promote_object"]) {
    registerTransferWorkflowTool(server, name, store, clientFactory);
  }
}

function registerAliasTool(server, name, description, inputSchema, handler) {
  if (server._registeredTools[name]) {
    return;
  }
  server.registerTool(name, { description, inputSchema }, handler);
}

function registerDatabaseTool(server, { name, description, table, returnFields, store, clientFactory }) {
  registerAliasTool(server, name, description, {
    connectionId: z.string(),
    applicationCode: z.string().optional(),
    taskNumber: z.string().optional(),
    requestNumber: z.string().optional(),
    programmer: z.string().optional(),
    status: z.string().optional().describe("TD/OMS task/fix status, if known."),
    text: z.string().optional().describe("Text to search in the short task description."),
    pathCode: z.string().optional(),
    objectCode: z.string().optional(),
    objectType: z.string().optional(),
    objectLibrary: z.string().optional(),
    memberCode: z.string().optional(),
    table: z.string().optional().describe("Override the default TD/OMS table/view for this tool."),
    returnFields: z.array(z.string()).optional(),
    fieldSelections: z.array(fieldSelectionSchema).optional(),
    whereClause: z.string().optional(),
    sortFields: z.array(sortFieldSchema).optional(),
    pageNumber: z.number().int().min(0).default(1),
    recordsPerPage: z.number().int().min(1).max(50).default(25),
    returnTotalRecords: z.boolean().default(true)
  }, async (input) => {
    let useTable = input.table || table;
    // Object transfer history has no task column; a read for a task alone
    // means the task's transfers.
    if (!input.table && useTable === OBJECT_TRANSFER_TABLE && hasValue(input.taskNumber) && !hasValue(input.objectCode)) {
      useTable = TASK_TRANSFER_TABLE;
    }
    // Labels: OMLAB holds the labels, OMLBO which objects carry them.
    if (!input.table && useTable === "OMLAB" && hasValue(input.objectCode)) {
      useTable = LABEL_LINK_TABLE;
    }
    // Comment text (OMXComment) is keyed by commentID only; what a comment is
    // about is in OMXCommentLink.
    if (!input.table && useTable === "OMXComment" && (hasValue(input.applicationCode) || hasValue(input.taskNumber) || hasValue(input.objectCode))) {
      useTable = "OMXCommentLink";
    }
    const missing = (MISSING_FIELDS_BY_TABLE[useTable] || []).filter((field) => hasValue(input[field]));
    const usable = { ...input };
    for (const field of missing) delete usable[field];
    const response = await queryDatabase(store, input.connectionId, {
      table: useTable,
      returnFields: input.returnFields || returnFields,
      fieldSelections: input.fieldSelections || commonFieldSelections(usable, useTable),
      whereClause: input.whereClause,
      sortFields: input.sortFields,
      pageNumber: input.pageNumber ?? 1,
      recordsPerPage: input.recordsPerPage ?? 25,
      returnTotalRecords: input.returnTotalRecords ?? true
    }, clientFactory);
    // A read TD/OMS refuses (*TERM) is not ok, whatever the HTTP status says.
    const failure = tdomsFailure(response);
    return result({
      ok: !failure,
      table: useTable,
      ...(failure ? { error: failure } : {}),
      ...(missing.length && !input.fieldSelections ? { ignoredFilters: missing, note: `${useTable} has no ${missing.join(", ")} column, so that filter was left out.` } : {}),
      response
    });
  });
}

// OMQRLH/getLogHistory wants this nested request; a flat one returns nothing.
function logHistoryBody(input) {
  return {
    applicationCode: input.applicationCode,
    pagingDetails: { pageNumber: input.pageNumber ?? 1, pageSize: input.recordsPerPage ?? 25 },
    filterRecords: compact({
      taskNumber: input.taskNumber,
      requestNumber: input.requestNumber,
      jobName: input.jobName,
      jobNumber: input.jobNumber,
      userIDOrUserClass: input.user,
      startDate: input.startDate,
      startTime: input.startTime
    }),
    searchFlags: { exactMatch: true, caseSensitive: false, isOROperator: false }
  };
}

function registerEndpointTool(server, { name, description, service, path, store, clientFactory, confirm, allowPathOverride = false, method = "POST" }) {
  const inputSchema = {
    connectionId: z.string(),
    body: z.record(z.string(), z.unknown()).default({}),
    confirm: z.boolean().optional()
  };
  if (allowPathOverride) {
    inputSchema.path = z.string().optional().describe("Dynamic endpoint path, such as /ref/{object}/{type}/{library}/{member}.");
  }

  registerAliasTool(server, name, description, inputSchema, async (input) => {
    if (confirm) {
      requireConfirmation(input.confirm, name);
    }
    const endpointPath = allowPathOverride ? input.path : path;
    if (!endpointPath) {
      throw new Error(`Provide path for ${name}.`);
    }
    const response = method === "GET"
      ? await tdomsGet(store, input.connectionId, service, endpointPath, clientFactory)
      : await tdomsPost(store, input.connectionId, service, endpointPath, input.body || {}, clientFactory);
    return result({ ok: true, response });
  });
}

function registerDiffTool(server, name, description) {
  registerAliasTool(server, name, description, {
    left: z.string(),
    right: z.string(),
    leftLabel: z.string().default("left"),
    rightLabel: z.string().default("right")
  }, async (input) => result({ ok: true, diff: simpleLineDiff(input.left, input.right, input.leftLabel, input.rightLabel) }));
}

function registerSourceCompareTool(server, name, description, store, clientFactory) {
  registerAliasTool(server, name, description, {
    connectionId: z.string(),
    leftBody: z.record(z.string(), z.unknown()).describe("Body for OMRSRC/object/get for the left/current source."),
    rightBody: z.record(z.string(), z.unknown()).describe("Body for OMRSRC/object/get for the right/production/revision source."),
    leftLabel: z.string().default("left"),
    rightLabel: z.string().default("right")
  }, async (input) => {
    const left = await tdomsPost(store, input.connectionId, "OMRSRC", "/object/get", input.leftBody, clientFactory);
    const right = await tdomsPost(store, input.connectionId, "OMRSRC", "/object/get", input.rightBody, clientFactory);
    const leftText = decodeBase64Text(left?.sourceCode);
    const rightText = decodeBase64Text(right?.sourceCode);
    return result({
      ok: true,
      left,
      right,
      diff: simpleLineDiff(leftText, rightText, input.leftLabel, input.rightLabel)
    });
  });
}

function registerTransferWorkflowTool(server, name, store, clientFactory) {
  registerAliasTool(server, name, "Run a transfer workflow with select, prepare, execute, and optional progress polling. Requires confirm: true.", {
    connectionId: z.string(),
    selectBody: z.record(z.string(), z.unknown()).optional(),
    prepareBody: z.record(z.string(), z.unknown()).optional(),
    executeBody: z.record(z.string(), z.unknown()).optional(),
    progressBody: z.record(z.string(), z.unknown()).optional(),
    runSelect: z.boolean().default(true),
    runPrepare: z.boolean().default(true),
    runExecute: z.boolean().default(true),
    getProgress: z.boolean().default(true),
    confirm: z.boolean().optional()
  }, async (input) => {
    requireConfirmation(input.confirm, name);
    const steps = {};
    if (input.runSelect) {
      steps.select = await tdomsPost(store, input.connectionId, "OMQRTO", "/select", input.selectBody || {}, clientFactory);
    }
    if (input.runPrepare) {
      steps.prepare = await tdomsPost(store, input.connectionId, "OMQRTO", "/prepare", input.prepareBody || input.selectBody || {}, clientFactory);
    }
    if (input.runExecute) {
      steps.execute = await tdomsPost(store, input.connectionId, "OMQRTO", "/execute", input.executeBody || input.prepareBody || input.selectBody || {}, clientFactory);
    }
    if (input.getProgress) {
      steps.progress = await tdomsPost(store, input.connectionId, "OMQRTO", "/progress", input.progressBody || input.executeBody || {}, clientFactory);
    }
    return result({ ok: true, steps });
  });
}

async function safeQuery(store, connectionId, input, clientFactory) {
  try {
    return await queryDatabase(store, connectionId, input, clientFactory);
  } catch (error) {
    return { ok: false, error: String(error?.message || error), table: input.table };
  }
}

function taskQuery(table, input) {
  return {
    table,
    fieldSelections: [
      { field: "applicationCode", value: input.applicationCode, operator: "EQ" },
      { field: taskFieldFor(table), value: input.taskNumber, operator: "EQ" }
    ],
    pageNumber: 1,
    recordsPerPage: 50,
    returnTotalRecords: true
  };
}

function requestQuery(table, input) {
  return {
    table,
    fieldSelections: [
      { field: "applicationCode", value: input.applicationCode, operator: "EQ" },
      { field: "requestNumber", value: input.requestNumber, operator: "EQ" }
    ],
    pageNumber: 1,
    recordsPerPage: 50,
    returnTotalRecords: true
  };
}

function objectQuery(table, input) {
  return {
    table,
    fieldSelections: commonFieldSelections(input),
    pageNumber: 1,
    recordsPerPage: 50,
    returnTotalRecords: true
  };
}

function commonFieldSelections(input, table) {
  return compactArray([
    input.applicationCode && { field: "applicationCode", value: input.applicationCode, operator: "EQ" },
    input.taskNumber && { field: taskFieldFor(table), value: input.taskNumber, operator: "EQ" },
    input.requestNumber && { field: "requestNumber", value: input.requestNumber, operator: "EQ" },
    input.programmer && { field: "programmer", value: input.programmer, operator: "EQ" },
    input.status && { field: "fixStatus", value: input.status, operator: "EQ" },
    input.text && { field: "shortFixDescription", value: input.text, operator: "CONTAINS", ignoreCase: true },
    input.pathCode && { field: "pathCode", value: input.pathCode, operator: "EQ" },
    input.objectCode && { field: "objectCode", value: input.objectCode, operator: "EQ" },
    input.objectType && { field: "objectType", value: input.objectType, operator: "EQ" },
    input.objectLibrary && { field: "objectLibrary", value: input.objectLibrary, operator: "EQ" },
    input.memberCode && { field: "memberCode", value: input.memberCode, operator: "EQ" }
  ]);
}

function simpleLineDiff(leftText, rightText, leftLabel = "left", rightLabel = "right") {
  const left = String(leftText || "").split(/\r?\n/);
  const right = String(rightText || "").split(/\r?\n/);
  const max = Math.max(left.length, right.length);
  const lines = [`--- ${leftLabel}`, `+++ ${rightLabel}`];
  for (let index = 0; index < max; index += 1) {
    const leftLine = left[index];
    const rightLine = right[index];
    if (leftLine === rightLine) {
      continue;
    }
    lines.push(`@@ line ${index + 1} @@`);
    if (leftLine !== undefined) {
      lines.push(`- ${leftLine}`);
    }
    if (rightLine !== undefined) {
      lines.push(`+ ${rightLine}`);
    }
  }
  return lines.join("\n");
}

function replaceLiteral(sourceText, searchText, replacementText, { occurrence = 1, replaceAll = false } = {}) {
  if (!searchText) {
    throw new Error("searchText cannot be empty.");
  }

  if (replaceAll) {
    const replacements = sourceText.split(searchText).length - 1;
    if (replacements === 0) {
      throw new Error("searchText was not found in source.");
    }
    return {
      text: sourceText.split(searchText).join(replacementText),
      replacements
    };
  }

  let fromIndex = 0;
  let foundAt = -1;
  for (let index = 0; index < occurrence; index += 1) {
    foundAt = sourceText.indexOf(searchText, fromIndex);
    if (foundAt === -1) {
      throw new Error(`searchText occurrence ${occurrence} was not found in source.`);
    }
    fromIndex = foundAt + searchText.length;
  }

  return {
    text: `${sourceText.slice(0, foundAt)}${replacementText}${sourceText.slice(foundAt + searchText.length)}`,
    replacements: 1
  };
}

function splitTextByUtf8Bytes(text, maxBytes) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return [text];
  }

  const chunks = [];
  let current = "";
  for (const char of text) {
    const candidate = current + char;
    if (current && Buffer.byteLength(candidate, "utf8") > maxBytes) {
      chunks.push(current);
      current = char;
    } else {
      current = candidate;
    }
  }
  if (current || chunks.length === 0) {
    chunks.push(current);
  }
  return chunks;
}

function compileQueueBody(input, processingArray = { clearAll: false }) {
  return compact({
    applicationCode: input.applicationCode,
    taskNumber: input.taskNumber,
    objectCode: input.objectCode || "",
    objectType: input.objectType || "",
    objectLibrary: input.objectLibrary || "",
    detail: input.detail || "",
    processingArray
  });
}

function summarizeCompileEvents(events) {
  const messages = collectMessageObjects(events);
  const severityCounts = {};
  const errorLike = [];

  for (const message of messages) {
    const severity = message.severity ?? message.messageSeverity ?? message.type ?? message.Type;
    const normalizedSeverity = severity === undefined ? "unknown" : String(severity);
    severityCounts[normalizedSeverity] = (severityCounts[normalizedSeverity] || 0) + 1;

    const numericSeverity = Number(normalizedSeverity);
    const messageText = message.messageText || message.text || message.Text || message.message || "";
    if (Number.isFinite(numericSeverity) && numericSeverity >= 30) {
      errorLike.push({
        severity: numericSeverity,
        line: message.lineNumber ?? message.lineNr ?? message["Line Nr."] ?? message.line,
        messageId: message.messageId ?? message.messageID ?? message["Message ID"],
        text: messageText,
        sourceFile: message.sourceFile ?? message.SourceFile
      });
    }
  }

  return {
    totalMessages: messages.length,
    severityCounts,
    hasErrors: errorLike.length > 0,
    errors: errorLike.slice(0, 20)
  };
}

function collectMessageObjects(value, output = []) {
  if (!value) {
    return output;
  }

  if (Array.isArray(value)) {
    for (const entry of value) {
      collectMessageObjects(entry, output);
    }
    return output;
  }

  if (typeof value !== "object") {
    return output;
  }

  const keys = Object.keys(value);
  if (keys.some((key) => /message|severity|sourcefile|line/i.test(key))) {
    output.push(value);
  }

  for (const entry of Object.values(value)) {
    collectMessageObjects(entry, output);
  }

  return output;
}

function requireConfirmation(confirm, action) {
  if (confirm !== true) {
    throw new Error(`Refusing to ${action}. Re-run with confirm: true after the user approves the action.`);
  }
}

function isUnauthorized(error) {
  return /\b401\b/.test(String(error?.message || error));
}

function decodeBase64Text(value) {
  if (!value) {
    return "";
  }

  try {
    return Buffer.from(value, "base64").toString("utf8");
  } catch {
    return "";
  }
}

function compactArray(values) {
  return values.filter(Boolean);
}

function compact(value) {
  if (Array.isArray(value)) {
    return value.map(compact);
  }

  if (!value || typeof value !== "object") {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .map(([key, entry]) => [key, compact(entry)])
  );
}

function result(structuredContent) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(structuredContent, null, 2)
      }
    ],
    structuredContent
  };
}

const OPS = Object.freeze({
  result,
  requireConfirmation,
  compact,
  hasValue,
  tdomsPost,
  tdomsGet,
  tdomsFailure,
  queryDatabase,
  extractRecords,
  readSourcePage,
  buildImpactPath,
  resolveConnectionId
});
