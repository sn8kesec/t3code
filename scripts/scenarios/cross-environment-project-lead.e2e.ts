import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { CommandId, EnvironmentId } from "@t3tools/contracts";
import { expect } from "e2e";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { SECOND_HOME, startSecondServer } from "./second-server.ts";
import { environmentId, makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

const pairing = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ credential: Schema.String })),
);

test(
  "Two no-remote project checkouts share one Lead and retain their environment labels",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const primary = app.baseUrl ?? "";
    const remote = startSecondServer(primary);
    try {
      const { host, token } = await remote.ready;
      const homeRoot = await t3.project("Linked Local Project");
      const memberRoot = await makeState(SECOND_HOME).state.project("Linked Local Project");
      const homeThread = await t3.thread({
        project: homeRoot,
        title: "Home fixture thread",
        messages: ["Ready"],
      });
      const memberThread = await makeState(SECOND_HOME).state.thread({
        project: memberRoot,
        title: "Member fixture thread",
        messages: ["Ready"],
      });
      await runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const a = yield* rpcClient(T3_HOME, primary);
            const b = yield* rpcClient(SECOND_HOME, host);
            const [homeEnv, memberEnv] = yield* Effect.all([
              environmentId(primary),
              environmentId(host),
            ]);
            for (const owner of [a, b]) {
              yield* owner["server.updateSettings"]({ patch: { linkedEnvironmentsEnabled: true } });
            }
            const { credential } = yield* makeState(SECOND_HOME)
              .cli(["auth", "pairing", "create", "--json"])
              .pipe(Effect.flatMap((result) => pairing(result.stdout)));
            yield* a["peerLinks.link"]({
              url: host,
              alternateUrls: [],
              pairingCode: credential,
              access: "read-only",
            });

            const find = (owner: typeof a, workspaceRoot: string) =>
              owner["orchestration.subscribeShell"]({}).pipe(
                Stream.filter((item) => item.kind === "snapshot"),
                Stream.runHead,
                Effect.flatMap((result) => {
                  const snapshot =
                    result._tag === "Some" && result.value.kind === "snapshot"
                      ? result.value.snapshot
                      : null;
                  const project = snapshot?.projects.find(
                    (project) => project.workspaceRoot === workspaceRoot,
                  );
                  return project === undefined
                    ? Effect.die("The disposable project did not appear in the shell")
                    : Effect.succeed(project);
                }),
              );
            const [home, member] = yield* Effect.all([find(a, homeRoot), find(b, memberRoot)]);
            const local = yield* a["projects.ensureLead"]({ projectId: home.id });
            const duplicate = yield* b["projects.ensureLead"]({ projectId: member.id });
            expect(local.state).toBe("bound");
            expect(duplicate.state).toBe("bound");
            const random = yield* SecureRandom.SecureRandom;
            const request = {
              requestId: CommandId.make(yield* random.uuidV4()),
              home: { environmentId: EnvironmentId.make(homeEnv), projectId: home.id },
              member: { environmentId: EnvironmentId.make(memberEnv), projectId: member.id },
            };
            const abandoned = { ...request, requestId: CommandId.make(yield* random.uuidV4()) };
            expect(
              yield* a["projects.changeAssociation"]({
                ...abandoned,
                action: "reserve",
                leadRevision: local.revision,
              }),
            ).toMatchObject({ state: "reserved" });
            expect((yield* find(a, homeRoot)).pendingMembers).toEqual([abandoned]);
            expect(
              yield* b["projects.changeAssociation"]({
                ...abandoned,
                action: "cancelMember",
              }),
            ).toMatchObject({ state: "cancelled" });
            expect(
              yield* a["projects.changeAssociation"]({
                ...abandoned,
                action: "closeHome",
              }),
            ).toMatchObject({ state: "cancelled" });
            expect((yield* find(a, homeRoot)).pendingMembers).toBeUndefined();
            expect(
              yield* b["projects.changeAssociation"]({
                ...abandoned,
                action: "attach",
                leadRevision: duplicate.revision,
              }),
            ).toMatchObject({ state: "cancelled" });
            expect(
              yield* a["projects.changeAssociation"]({
                ...request,
                action: "reserve",
                leadRevision: local.revision,
              }),
            ).toMatchObject({ state: "reserved" });
            expect(
              (yield* Effect.result(
                a["projects.changeAssociation"]({ ...request, action: "confirm" }),
              ))._tag,
            ).toBe("Failure");
            expect(
              yield* b["projects.changeAssociation"]({
                ...request,
                action: "attach",
                leadRevision: duplicate.revision,
              }),
            ).toMatchObject({ state: "attached", formerLeadThreadId: duplicate.threadId });
            expect(
              yield* a["projects.changeAssociation"]({ ...request, action: "confirm" }),
            ).toMatchObject({ state: "confirmed" });
            expect(yield* a["projects.ensureLead"]({ projectId: home.id })).toMatchObject({
              state: "bound",
              threadId: local.threadId,
            });
            expect(yield* b["projects.ensureLead"]({ projectId: member.id })).toMatchObject({
              state: "suppressed",
              threadId: null,
            });
          }),
        ).pipe(Effect.provide(NodeCrypto.layer)),
      );

      await t3.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog", "Add Environment", { exact: true });
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      await expect(dialog).toHaveCount(0, { timeout: 30_000 });

      const assertRows = async (grouped: boolean) => {
        for (const [threadId, text] of [
          [homeThread.threadId, "Home fixture thread"],
          [memberThread.threadId, "Member fixture thread"],
        ]) {
          const row = browser.locator(`[data-sidebar-row$="${threadId}"]`);
          await expect(row).toBeVisible();
          await expect(row).toHaveAttribute("aria-label", new RegExp(`${text}.*Scenario`));
        }
        if (grouped) {
          const parents = await browser.evaluate(
            ([homeId, memberId]) =>
              [homeId, memberId].map(
                (id) =>
                  Array.from(document.querySelectorAll("[data-sidebar-row]"))
                    .find((row) => row.getAttribute("data-sidebar-row")?.endsWith(`:${id}`))
                    ?.getAttribute("data-sidebar-parent") ?? null,
              ),
            [homeThread.threadId, memberThread.threadId],
          );
          expect(parents[0]).toBeTruthy();
          expect(parents[0]).toEqual(parents[1]);
        }
        await expect(screen.getByText("Former Lead", { exact: true })).toBeVisible();
      };
      await t3.open(homeThread);
      await assertRows(false);
      await app.screenshot("linked-project-standard-sidebar");
      await app.open("/settings/labs");
      await screen.getByRole("switch", "Boring sidebar (group by project)").check();
      await t3.open(homeThread);
      await assertRows(true);
      await app.screenshot("linked-project-compact-sidebar");
    } finally {
      await remote.stop();
    }
  },
);
