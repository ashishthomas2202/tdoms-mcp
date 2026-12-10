# Changelog

## 0.11.0

- Add the solution conflict step that Octo shows as a wizard. When `OMQRCL/process` is refused (`OMQB501`, `OMQB504`), `tdoms_connection_list_process` now connects the person's connection-list entries one by one and returns each conflict with the object, the task that already has it and the numbered choices, instead of a blank error. `tdoms_solution_connect` does the same for a direct connect. The new `tdoms_solution_conflict_resolve` carries out the choice the person picked (skip, remove from the list, or one of the connect choices) and previews it without `confirm: true`.
- Treat HTTP 409 from `OMQRTO/prepare` as what it is: a prepared transfer with pre-transfer checks. `tdoms_transfer_prepare` returns the transfer number and each check with what it found and who may accept it. `tdoms_transfer_execute_number` does not run such a transfer until `confirmChecks: true` is passed, and never when a check is not the signed-in person's to accept.
- Fix reads that asked for a table or column the site does not have: task and object transfer history (`OMFTH` for a task; no task filter on object history), task log history (`OMQRLH/getLogHistory` with its nested request), connection list entries (`OMSCLV1`), compile overrides (`OMCOB`), labels (`OMLAB`, `OMLBO` by object), comments (`OMXCommentLink` by task or object), and the labels and transfers parts of `tdoms_task_details`. A filter a table cannot take is left out and named in the answer. A read TD/OMS refuses is now `ok: false` with the reason.
- Add views to `tdoms_get_view`: `remoteJobs` (remote job monitor), `taskTransfers`, `logHistory`, `versionConflicts` and `connectionList`.
- `tdoms_new_object_create` sends a data area to `tdoms_data_area_create` instead of failing with OMQ1047.
- Failed calls carry the HTTP status and the parsed TD/OMS answer on the error.

## 0.10.4

- Mark every tool with MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) from one table in `src/tool-annotations.js`, so clients that review tool calls can let reads through. Registration fails for a tool missing from the table.
- Add `tdoms_run_read_tool`, which runs only read-only catalog tools and is itself marked read-only. `tdoms_describe_tools` reports `readOnly` for each tool. Tool behaviour and `confirm: true` rules are unchanged.

## 0.10.3

- Fix disconnecting solutions from a task. `disconnect-solutions` and `tdoms_solution_disconnect` posted a flat body that TD/OMS read as an unregistered IFS object. They now read the task's solution rows and post the nested `OMQRSO/multiDisconnect` request, disconnect only by default, with deleting the object and source as an explicit, clearly previewed choice. Solutions that are not on the task are refused before posting.
- Fix `move-solutions`, `change-solution-type`, and the connect, lock, unlock, move, and change solution tools, which had the same flat-body fault. They now build the nested requests (`/multiMove`, `/multiChange`, `/multiLock`, `/multiUnlock`, `/connect`) and take typed inputs. `tdoms_solution_action` rejects flat bodies.

## 0.10.2

- Fix linking a task to a tracker issue. `link-task-to-issue`, `link-issue-to-task`, `unlink-task-from-issue`, `tdoms_task_link_ticket`, and `tdoms_task_unlink_ticket` now post the TD/OMS link request fields (`freeFormatProductId`, `urlToItem`, `urlToProduct`, `universalUniqueId`, `disableIndicator`, `remoteIssueInformation`) instead of the read-side names, which TD/OMS rejected with "The product Id may not be blank." The plan defaults the product id and issue URL form from the application's existing links, checks for an existing link first, and refuses to post with a blank product id or issue URL.
- Fix `tdoms_task_tickets`, `tdoms_task_backlinks`, `tdoms_task_requests`, `tdoms_task_details`, and the `trackerLinks` option set, which queried a table or task field that TD/OMS does not have. They now read `OMXRequestTaskLink` by `taskNumber`.

## 0.10.1

- Fix the command entry so npm keeps the `tdoms-mcp` command.
