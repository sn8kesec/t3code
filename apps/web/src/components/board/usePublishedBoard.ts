import { BoardPublishedView, type EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { useFilesystemReadAccess } from "~/state/filesystem";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentQuery } from "~/state/query";

export const BOARD_DIRECTORY = "~/.local/share/chief/board";
const decodeView = Schema.decodeUnknownOption(Schema.fromJsonString(BoardPublishedView));

export function usePublishedBoard(environmentId: EnvironmentId | null) {
  const access = useFilesystemReadAccess(environmentId);
  const canRead = environmentId !== null && access.canReadFiles;
  const published = useEnvironmentQuery(
    canRead
      ? projectEnvironment.readFile({
          environmentId,
          input: {
            cwd: "~/",
            relativePath: `${BOARD_DIRECTORY}/board-view.json`,
            allowMissing: true,
          },
        })
      : null,
  );
  const file = published.data;
  const view =
    file && file.exists !== false && !file.truncated
      ? Option.getOrNull(decodeView(file.contents))
      : null;
  const hostMismatch = view?.host != null && view.host.environment !== environmentId;
  return { access, canRead, published, view, hostMismatch };
}
