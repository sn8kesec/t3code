import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "../../i18n/messages";
import { readLocalApi } from "../../localApi";
import { usePrimaryEnvironment } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ChiefMenuAction, PrimaryChief } from "./boardSidebar";

export function usePrimaryChiefDesignation(): PrimaryChief | null {
  const environment = usePrimaryEnvironment();
  const environmentId =
    environment?.serverConfig?.environment.capabilities.chiefInbox === true
      ? environment.environmentId
      : null;
  const { data } = useEnvironmentQuery(
    environmentId === null
      ? null
      : serverEnvironment.chiefInboxStatus({ environmentId, input: {} }),
  );
  return environmentId === null
    ? null
    : {
        environmentId,
        designation: data?.designation,
        canDesignate: data?.canDesignate === true,
      };
}

export function useChiefMenuCommand() {
  const setChief = useAtomCommand(serverEnvironment.setChief, { reportFailure: false });
  return async (action: ChiefMenuAction, threadRef: ScopedThreadRef, title: string) => {
    if (action === "stop-chief") {
      const confirmed = await settlePromise(
        async () =>
          (await readLocalApi()?.dialogs.confirm(
            [
              m(msg('Stop using "{title}" as Chief?', { title })),
              m(
                msg(
                  'Until you choose another Chief, a single pinned thread titled "Chief" takes the Chief slot.',
                ),
              ),
            ].join("\n"),
          )) ?? false,
      );
      if (confirmed._tag !== "Success" || !confirmed.value) return;
    }
    const result = await setChief({
      environmentId: threadRef.environmentId,
      input: { threadId: action === "make-chief" ? threadRef.threadId : null },
    });
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not update Chief")),
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      }),
    );
  };
}
