import { Box, type DOMElement } from "ink";
import React, { useLayoutEffect } from "react";
import type { AbsolutePath } from "../../domain/ids.js";
import type { ChatDetail, FileIconMode } from "../../store/local-config.js";
import { ChatStream } from "../ChatStream.js";
import { useAppActions } from "./app-context.js";
import { TranscriptSearchHost } from "./TranscriptSearchHost.js";
import { useActiveSessionTranscript } from "./use-store-snapshots.js";
import { useTranscriptSearch } from "./use-transcript-search.js";

export interface ChatTranscriptAreaProps {
  readonly sessionFolder: AbsolutePath;
  readonly hasMessages: boolean;
  readonly hideTrailingChoices: boolean;
  readonly headerNode?: React.JSX.Element;
  readonly scrollKeysActive: boolean;
  readonly mouseScrollActive: boolean;
  readonly searchActive: boolean;
  readonly transcriptShortcutsActive: boolean;
  readonly fileIcons: FileIconMode;
  readonly chatDetail: ChatDetail;
  readonly columns: number;
  readonly promptBoxRef: React.RefObject<DOMElement | null>;
  readonly welcomeSlot: React.JSX.Element;
  readonly middleSlot: React.JSX.Element;
  readonly promptSlot: React.JSX.Element;
}

const EMPTY_OVERRIDES: ReadonlyMap<string, boolean> = new Map();
const NOOP = () => {};

export const ChatTranscriptArea = React.memo(function ChatTranscriptArea({
  sessionFolder,
  hasMessages,
  hideTrailingChoices,
  headerNode,
  scrollKeysActive,
  mouseScrollActive,
  searchActive,
  transcriptShortcutsActive,
  fileIcons,
  chatDetail,
  columns,
  promptBoxRef,
  welcomeSlot,
  middleSlot,
  promptSlot,
}: ChatTranscriptAreaProps): React.JSX.Element {
  const {
    store,
    readOwner,
    isSessionSwitchPending,
    dispatch,
    showStatusNotice,
    searchConsumedKeyRef,
    transcriptViewRef,
    transcriptBridgeRef,
    expansionStoreRef,
    handleCopySelection,
  } = useAppActions();

  const transcript = useActiveSessionTranscript(store, true);
  const [width, setWidth] = React.useState(columns);
  const searchController = useTranscriptSearch({
    width,
    session: transcript,
    workspaceRoot: sessionFolder,
    searchActive,
    readOwner,
    isInputSuppressed: isSessionSwitchPending,
    dispatch,
    notice: showStatusNotice,
    consumedKeyRef: searchConsumedKeyRef,
    expansionStoreRef,
  });

  const streamRef = searchController.stream;

  useLayoutEffect(() => {
    transcriptViewRef.current = {
      columns,
      contentWidth: () => streamRef.current?.contentWidth() ?? columns,
      expanded: searchController.expanded,
      find: searchController.find,
      overrides: searchController.overrides,
    };
    transcriptBridgeRef.current = {
      captureAndOpen: searchController.captureAndOpen,
      restoreScroll: searchController.restoreScroll,
      clearSearch: searchController.clearSearch,
    };
    return () => {
      transcriptViewRef.current = {
        columns,
        expanded: false,
        find: NOOP,
        overrides: EMPTY_OVERRIDES,
      };
      transcriptBridgeRef.current = {
        captureAndOpen: NOOP,
        restoreScroll: NOOP,
        clearSearch: NOOP,
      };
    };
  }, [
    transcriptViewRef,
    transcriptBridgeRef,
    streamRef,
    columns,
    searchController.expanded,
    searchController.find,
    searchController.overrides,
    searchController.captureAndOpen,
    searchController.restoreScroll,
    searchController.clearSearch,
  ]);

  const searching = searchController.search !== null;

  return (
    <>
      {hasMessages && transcript ? (
        <ChatStream
          key={transcript.sessionId}
          entries={transcript.entries}
          activeTurn={transcript.activeTurn}
          hideTrailingChoices={hideTrailingChoices}
          headerNode={headerNode}
          scrollKeysActive={scrollKeysActive}
          isScrollKeySuppressed={isSessionSwitchPending}
          mouseScrollActive={mouseScrollActive}
          workspaceRoot={sessionFolder}
          fileIcons={fileIcons}
          chatDetail={chatDetail}
          ref={searchController.stream}
          match={searchController.match}
          transcriptExpanded={searchController.expanded}
          expansionOverrides={searchController.overrides}
          columns={columns}
          onContentWidth={setWidth}
          onCopySelection={handleCopySelection}
        />
      ) : (
        welcomeSlot
      )}

      {middleSlot}

      <TranscriptSearchHost controller={searchController} active={transcriptShortcutsActive} columns={columns} />

      <Box ref={promptBoxRef} display={searching ? "none" : "flex"} flexDirection="column" flexShrink={0}>
        {promptSlot}
      </Box>
    </>
  );
});
