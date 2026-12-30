/**
 * Search command - full-text search across all indexed conversations
 *
 * Usage: dex search <query> [--limit <n>]
 *
 * Interactive TUI with 4-level navigation:
 * 1. List view - search results with j/k navigation
 * 2. Matches view - all matches in a conversation
 * 3. Conversation view - full conversation with highlighted message
 * 4. Message view - single message with full content
 */

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { Box, Text, useInput, useApp } from 'ink';
import { withFullScreen, useScreenSize } from 'fullscreen-ink';
import type { FileSearchMatch } from '../../db/repository';
import { findResults, type SearchOptions } from './find';
import {
  ResultRow,
  MatchesView,
  ConversationView,
  MessageDetailView,
  ExportActionMenu,
  StatusToast,
} from '../components/index';
import { useNavigation, useExport } from '../hooks/index';
import {
  formatConversationCount,
  formatMessageCount,
} from '../../utils/format';
import { type SearchResponse, type Conversation, type ConversationResult } from '../../schema/index';

function SearchApp({ query, options }: { query: string; options: SearchOptions }) {
  const filePattern = options.file;
  const { exit } = useApp();
  const { width, height } = useScreenSize();

  // Search state
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [response, setResponse] = useState<SearchResponse | null>(null);
  const [fileMatches, setFileMatches] = useState<Map<string, FileSearchMatch[]>>(new Map());

  // Multi-select state (only in list view)
  const [multiSelectMode, setMultiSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  // Layout calculations
  const headerHeight = 3;
  const footerHeight = 2;
  const rowHeight = 5; // 3 content rows + marginBottom=2
  const availableHeight = height - headerHeight - footerHeight;
  const visibleCount = Math.max(1, Math.floor(availableHeight / rowHeight));

  // Convert search results to display items
  const displayItems: ConversationResult[] = useMemo(() => {
    if (!response) return [];
    return response.results;
  }, [response]);

  // Navigation hook
  const { state: navState, expandedResult, handleNavigationInput } = useNavigation({
    displayItems,
    availableHeight,
    width,
    hasSearchResults: true,
    onExitList: undefined, // No back from list in search command
  });

  // Get conversations for export
  const getConversationsToExport = useCallback((): Conversation[] => {
    if (multiSelectMode && selectedIds.size > 0 && response) {
      return response.results
        .filter((r) => selectedIds.has(r.conversation.id))
        .map((r) => r.conversation);
    }
    // Single conversation export based on view
    if (navState.viewMode === 'list' && response) {
      const conv = response.results[navState.selectedIndex]?.conversation;
      return conv ? [conv] : [];
    }
    if (expandedResult) {
      return [expandedResult.conversation];
    }
    return [];
  }, [multiSelectMode, selectedIds, response, navState.viewMode, navState.selectedIndex, expandedResult]);

  // Export hook
  const {
    exportMode,
    exportActionIndex,
    statusMessage,
    statusType,
    statusVisible,
    openExportMenu,
    handleExportInput,
  } = useExport({ getConversations: getConversationsToExport });

  useEffect(() => {
    findResults(query, options).then(({ response, files }) => {
      setResponse(response);
      setFileMatches(files);
    }).catch(err => setError(err instanceof Error ? err.message : String(err)))
      .finally(() => setLoading(false));
  }, [query, options]);

  // Scroll offset for list view
  const scrollOffset = useMemo(() => {
    if (!response) return 0;
    const maxOffset = Math.max(0, response.results.length - visibleCount);
    if (navState.selectedIndex < visibleCount) return 0;
    return Math.min(navState.selectedIndex - visibleCount + 1, maxOffset);
  }, [navState.selectedIndex, visibleCount, response]);

  const visibleResults = useMemo(() => {
    if (!response) return [];
    return response.results.slice(scrollOffset, scrollOffset + visibleCount);
  }, [response, scrollOffset, visibleCount]);

  useInput((input, key) => {
    // Priority 1: Quit
    if (input === 'q' || (key.escape && !multiSelectMode && exportMode === 'none' && navState.viewMode === 'list')) {
      exit();
      return;
    }

    // Priority 2: Export menu handling
    if (handleExportInput(input, key)) {
      return;
    }

    if (!response || response.results.length === 0) return;

    // Priority 3: Export trigger (works in ALL view modes)
    if (input === 'e') {
      if (multiSelectMode) {
        if (selectedIds.size > 0) {
          openExportMenu();
        }
      } else if (getConversationsToExport().length > 0) {
        openExportMenu();
      }
      return;
    }

    // Priority 4: Multi-select mode handling in list view
    if (navState.viewMode === 'list' && multiSelectMode) {
      if (input === ' ') {
        const current = response.results[navState.selectedIndex];
        if (current) {
          setSelectedIds((prev) => {
            const next = new Set(prev);
            if (next.has(current.conversation.id)) {
              next.delete(current.conversation.id);
            } else {
              next.add(current.conversation.id);
            }
            return next;
          });
        }
        return;
      }
      if (input === 'v' || key.escape) {
        setMultiSelectMode(false);
        setSelectedIds(new Set());
        return;
      }
    }

    // Multi-select trigger in list view
    if (navState.viewMode === 'list' && input === 'v') {
      setMultiSelectMode(true);
      return;
    }

    // Priority 5: Navigation (uses shared hook)
    if (handleNavigationInput(input, key)) {
      return;
    }
  });

  if (loading) {
    const searchLabel = filePattern && !query
      ? `files matching "${filePattern}"`
      : filePattern
        ? `"${query}" in files matching "${filePattern}"`
        : `"${query}"`;
    return (
      <Box width={width} height={height} alignItems="center" justifyContent="center">
        <Text color="cyan">Searching for {searchLabel}...</Text>
      </Box>
    );
  }

  if (error) {
    return (
      <Box width={width} height={height} flexDirection="column" padding={1}>
        <Text color="red">Error: {error}</Text>
        <Text dimColor>Press q to exit</Text>
      </Box>
    );
  }

  if (!response) {
    return (
      <Box width={width} height={height} alignItems="center" justifyContent="center">
        <Text color="red">No response</Text>
      </Box>
    );
  }

  // Footer keybindings
  const Key = ({ k }: { k: string }) => <Text color="white">{k}</Text>;
  const Sep = () => <Text dimColor> · </Text>;

  let footerContent: React.ReactNode;
  if (navState.viewMode === 'message') {
    footerContent = navState.toolNavigationMode ? (
      // Tool navigation mode footer
      <>
        <Text color="cyan" bold>TOOLS </Text>
        <Key k="j/k" /><Text dimColor>: nav tools</Text><Sep />
        <Key k="Enter/Space" /><Text dimColor>: expand</Text><Sep />
        <Key k="Tab" /><Text dimColor>: exit</Text><Sep />
        <Key k="Esc" /><Text dimColor>: back</Text><Sep />
        <Key k="q" /><Text dimColor>: quit</Text>
      </>
    ) : (
      // Normal scroll mode footer
      <>
        <Key k="e" /><Text dimColor>: export</Text><Sep />
        <Key k="j/k" /><Text dimColor>: scroll</Text><Sep />
        <Key k="Tab" /><Text dimColor>: tools</Text><Sep />
        <Key k="n/p" /><Text dimColor>: msg</Text><Sep />
        <Key k="Esc" /><Text dimColor>: back</Text><Sep />
        <Key k="q" /><Text dimColor>: quit</Text>
      </>
    );
  } else if (navState.viewMode === 'conversation') {
    footerContent = (
      <>
        <Key k="e" /><Text dimColor>: export</Text><Sep />
        <Key k="j/k" /><Text dimColor>: select</Text><Sep />
        <Key k="Enter" /><Text dimColor>: view full</Text><Sep />
        <Key k="Esc" /><Text dimColor>: back</Text><Sep />
        <Key k="q" /><Text dimColor>: quit</Text>
      </>
    );
  } else if (navState.viewMode === 'matches') {
    footerContent = (
      <>
        <Key k="e" /><Text dimColor>: export</Text><Sep />
        <Key k="j/k" /><Text dimColor>: navigate</Text><Sep />
        <Key k="Enter" /><Text dimColor>: view conversation</Text><Sep />
        <Key k="Esc" /><Text dimColor>: back</Text><Sep />
        <Key k="q" /><Text dimColor>: quit</Text>
      </>
    );
  } else if (multiSelectMode) {
    footerContent = (
      <>
        <Key k="space" /><Text dimColor>: toggle</Text><Sep />
        <Key k="e" /><Text dimColor>: export{selectedIds.size > 0 ? ` (${selectedIds.size})` : ''}</Text><Sep />
        <Key k="j/k" /><Text dimColor>: navigate</Text><Sep />
        <Key k="Esc" /><Text dimColor>: cancel</Text><Sep />
        <Key k="q" /><Text dimColor>: quit</Text>
      </>
    );
  } else {
    footerContent = (
      <>
        <Key k="e" /><Text dimColor>: export</Text><Sep />
        <Key k="v" /><Text dimColor>: select</Text><Sep />
        <Key k="j/k" /><Text dimColor>: navigate</Text><Sep />
        <Key k="Enter" /><Text dimColor>: expand</Text><Sep />
        <Key k="q" /><Text dimColor>: quit</Text>
      </>
    );
  }

  return (
    <Box width={width} height={height} flexDirection="column">
      {/* Header */}
      <Box flexDirection="column" marginBottom={1}>
        <Box paddingX={1}>
          <Text bold color="white">Search </Text>
          {filePattern && !query ? (
            <Text color="yellow" bold>--file "{filePattern}"</Text>
          ) : filePattern ? (
            <>
              <Text color="cyan" bold>"{query}"</Text>
              <Text color="gray"> </Text>
              <Text color="yellow" bold>--file "{filePattern}"</Text>
            </>
          ) : (
            <Text color="cyan" bold>"{response.query}"</Text>
          )}
          <Text dimColor>
            {' '}— {formatConversationCount(response.totalConversations)}
            {response.totalMessages > 0 && `, ${formatMessageCount(response.totalMessages)}`}
            {' '}({response.searchTimeMs}ms)
            {response.searchMode && ` [${response.searchMode}]`}
          </Text>
        </Box>
        <Box paddingX={1}>
          <Text color="gray">{'─'.repeat(Math.max(0, width - 2))}</Text>
        </Box>
      </Box>

      {/* Content */}
      <Box flexDirection="column" flexGrow={1} paddingX={1}>
        {response.results.length === 0 ? (
          <Text dimColor>No results found.</Text>
        ) : navState.viewMode === 'message' && navState.combinedMessages[navState.selectedMessageIndex] ? (
          <MessageDetailView
            message={navState.combinedMessages[navState.selectedMessageIndex]!}
            messageFiles={navState.conversationMessageFiles}
            toolOutputBlocks={navState.toolOutputBlocks}
            contentSegments={navState.contentSegments}
            expandedToolIndices={navState.expandedToolIndices}
            focusedToolIndex={navState.focusedToolIndex}
            width={width - 2}
            height={availableHeight}
            scrollOffset={navState.messageScrollOffset}
            query={query}
          />
        ) : navState.viewMode === 'conversation' && expandedResult ? (
          <ConversationView
            conversation={expandedResult.conversation}
            messages={navState.combinedMessages}
            files={navState.conversationFiles}
            messageFiles={navState.conversationMessageFiles}
            width={width - 2}
            height={availableHeight}
            scrollOffset={navState.conversationScrollOffset}
            highlightMessageIndex={navState.highlightMessageIndex}
            selectedIndex={navState.selectedMessageIndex}
          />
        ) : navState.viewMode === 'matches' && expandedResult ? (
          <MatchesView
            result={expandedResult}
            files={navState.conversationFiles}
            messageFiles={navState.conversationMessageFiles}
            width={width - 2}
            height={availableHeight}
            scrollOffset={navState.expandedScrollOffset}
            selectedMatchIndex={navState.expandedSelectedMatch}
            query={query}
            indexMap={navState.messageIndexMap}
            combinedMessageCount={navState.combinedMessages.length}
          />
        ) : (
          visibleResults.map((result, idx) => {
            const actualIndex = scrollOffset + idx;
            const convFileMatches = fileMatches.get(result.conversation.id);
            const isChecked = selectedIds.has(result.conversation.id);
            return (
              <Box key={result.conversation.id} flexDirection="row">
                {multiSelectMode && (
                  <Text color={isChecked ? 'green' : 'gray'}>
                    {isChecked ? '[✓] ' : '[ ] '}
                  </Text>
                )}
                <ResultRow
                  result={result}
                  isSelected={actualIndex === navState.selectedIndex}
                  width={multiSelectMode ? width - 6 : width - 2}
                  query={query}
                  fileMatches={convFileMatches}
                  index={actualIndex}
                />
              </Box>
            );
          })
        )}
      </Box>

      {/* Footer */}
      <Box flexDirection="column">
        <Box paddingX={1}>
          <Text color="gray">{'─'.repeat(Math.max(0, width - 2))}</Text>
        </Box>
        <Box paddingX={1} justifyContent="space-between">
          <Text>{footerContent}</Text>
          {navState.viewMode === 'list' && response.results.length > visibleCount && (
            <Text color="gray">
              {scrollOffset + 1}-{Math.min(scrollOffset + visibleCount, response.results.length)} of {response.results.length}
            </Text>
          )}
        </Box>
      </Box>

      {/* Export action menu overlay */}
      {exportMode === 'action-menu' && (
        <ExportActionMenu
          selectedIndex={exportActionIndex}
          conversationCount={getConversationsToExport().length}
          width={width}
          height={height}
        />
      )}

      {/* Status toast */}
      {statusVisible && (
        <StatusToast
          message={statusMessage}
          type={statusType}
          width={width}
          height={height}
        />
      )}
    </Box>
  );
}

export async function runSearch(query: string, options: SearchOptions) {
  const app = withFullScreen(<SearchApp query={query} options={options} />);
  await app.start();
  await app.waitUntilExit();
}
