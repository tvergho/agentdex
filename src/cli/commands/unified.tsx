/**
 * Unified command - default entry point when running `dex` with no arguments
 *
 * Home screen with logo, search input, and keyboard shortcuts.
 * Press Tab to see recent conversations, type to search.
 *
 * Navigation:
 * - Type to search, Enter to execute
 * - Tab to toggle recent conversations
 * - Enter with empty query shows recent
 * - Escape to go back
 * - Ctrl+C to quit, or q from the list
 */

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import cliTruncate from 'cli-truncate';
import { Box, Text, useInput, useApp } from 'ink';
import { withFullScreen, useScreenSize } from 'fullscreen-ink';
import { connect } from '../../db/index';
import { findResults } from './find';
import { conversationRepo } from '../../db/repository';
import { spawnDexCommand } from '../../utils/spawn';
import { quickNeedsSync } from '../../utils/sync-cache';

// Get conversation count via child process to avoid blocking UI
function getCountInBackground(): Promise<number> {
  return new Promise((resolve) => {
    let resolved = false;
    const child = spawnDexCommand('count', ['--conversations'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });

    // Don't let child process keep parent alive
    child.unref();

    let output = '';
    child.stdout?.on('data', (data: Buffer) => {
      output += data.toString();
    });

    child.on('close', () => {
      if (resolved) return;
      resolved = true;
      // Parse last line (count command may have debug logs before the number)
      const lines = output.trim().split('\n');
      const lastLine = lines[lines.length - 1] || '0';
      const count = parseInt(lastLine.trim(), 10);
      resolve(isNaN(count) ? 0 : count);
    });

    child.on('error', () => {
      if (resolved) return;
      resolved = true;
      resolve(0);
    });

    // Timeout after 5 seconds
    setTimeout(() => {
      if (resolved) return;
      resolved = true;
      child.kill();
      resolve(0);
    }, 5000).unref();
  });
}

// Run sync in child process to avoid blocking UI
// Returns: { newCount: number } on success, null on error
function runSyncInBackground(
  onComplete: (result: { newCount: number; diff: number } | null, error?: string) => void
): void {
  // Get initial count first, then spawn sync
  getCountInBackground().then((initialCount) => {
    const child = spawnDexCommand('sync', [], {
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });

    // Don't let child process keep parent alive
    child.unref();

    // Capture stderr for error reporting
    let stderr = '';
    child.stderr?.on('data', (data: Buffer) => {
      stderr += data.toString();
    });

    child.on('close', (code) => {
      if (code === 0) {
        // Get new count after sync
        getCountInBackground().then((newCount) => {
          onComplete({ newCount, diff: Math.max(0, newCount - initialCount) });
        });
      } else {
        // Extract meaningful error from stderr
        const errorLine = stderr.split('\n').find(line => line.includes('Error') || line.includes('error')) || stderr.trim();
        const errorMsg = errorLine ? errorLine.slice(0, 100) : `Exit code ${code}`;
        onComplete(null, errorMsg);
      }
    });

    child.on('error', (err) => {
      onComplete(null, err.message);
    });
  });
}

// Get message count via child process (fast check for first load detection)
function getMessageCountInBackground(): Promise<number> {
  return new Promise((resolve) => {
    let resolved = false;
    const child = spawnDexCommand('count', ['--messages'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });

    child.unref();

    let output = '';
    child.stdout?.on('data', (data: Buffer) => {
      output += data.toString();
    });

    child.on('close', () => {
      if (resolved) return;
      resolved = true;
      // Parse last line (count command may have debug logs before the number)
      const lines = output.trim().split('\n');
      const lastLine = lines[lines.length - 1] || '0';
      const count = parseInt(lastLine.trim(), 10);
      resolve(isNaN(count) ? 0 : count);
    });

    child.on('error', () => {
      if (resolved) return;
      resolved = true;
      resolve(0);
    });

    // Timeout after 5 seconds
    setTimeout(() => {
      if (resolved) return;
      resolved = true;
      child.kill();
      resolve(0);
    }, 5000).unref();
  });
}

// Sync progress state (matches sync.tsx SyncProgress)
interface FirstLoadSyncProgress {
  phase: 'detecting' | 'discovering' | 'extracting' | 'syncing' | 'indexing' | 'enriching' | 'done' | 'error';
  currentSource?: string;
  projectsFound: number;
  projectsProcessed: number;
  conversationsFound: number;
  conversationsIndexed: number;
  conversationsSkipped: number;
  messagesIndexed: number;
  extractionProgress?: { current: number; total: number };
  errorMessage?: string;
}

// Run sync synchronously (blocking) - used only for first load
function runSyncBlocking(
  onProgress: (progress: FirstLoadSyncProgress) => void
): Promise<boolean> {
  return new Promise((resolve) => {
    const progress: FirstLoadSyncProgress = {
      phase: 'detecting',
      projectsFound: 0,
      projectsProcessed: 0,
      conversationsFound: 0,
      conversationsIndexed: 0,
      conversationsSkipped: 0,
      messagesIndexed: 0,
    };
    onProgress(progress);

    const child = spawnDexCommand('sync', [], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // Capture stderr for error reporting
    let stderr = '';
    child.stderr?.on('data', (data: Buffer) => {
      stderr += data.toString();
    });

    child.stdout?.on('data', (data: Buffer) => {
      const text = data.toString();

      // Parse progress from sync output (ANSI codes stripped)
      // Detect phase changes from spinner text
      if (text.includes('Detecting sources')) {
        progress.phase = 'detecting';
      } else if (text.includes('Discovering')) {
        progress.phase = 'discovering';
        const match = text.match(/Discovering (\w+)/);
        if (match) progress.currentSource = match[1];
      } else if (text.includes('Extracting')) {
        progress.phase = 'extracting';
        // Match "Extracting cursor (100/2609)..." or "Extracting cursor conversations..."
        const matchWithProgress = text.match(/Extracting (\S+) \((\d+)\/(\d+)\)/);
        const matchSimple = text.match(/Extracting (\S+)/);
        if (matchWithProgress) {
          progress.currentSource = matchWithProgress[1];
          progress.extractionProgress = {
            current: parseInt(matchWithProgress[2]!, 10),
            total: parseInt(matchWithProgress[3]!, 10),
          };
        } else if (matchSimple) {
          progress.currentSource = matchSimple[1];
          progress.extractionProgress = undefined;
        }
      } else if (text.includes('Syncing')) {
        progress.phase = 'syncing';
        const match = text.match(/Syncing (\w+)/);
        if (match) progress.currentSource = match[1];
      } else if (text.includes('Building search index')) {
        progress.phase = 'indexing';
        progress.currentSource = undefined;
      } else if (text.includes('Generating titles')) {
        progress.phase = 'enriching';
        progress.currentSource = undefined;
      } else if (text.includes('Sync complete')) {
        progress.phase = 'done';
        progress.currentSource = undefined;
      }

      // Parse counts from progress line: "Projects: X/Y | Conversations: A (B empty skipped) | Messages: M"
      // Also handles old format without skipped count for compatibility
      const countsMatch = text.match(/Projects:\s*(\d+)\/(\d+)\s*\|\s*Conversations:\s*(\d+)(?:\s*\((\d+)\s*empty skipped\))?\s*\|\s*Messages:\s*(\d+)/);
      if (countsMatch) {
        progress.projectsProcessed = parseInt(countsMatch[1]!, 10);
        progress.projectsFound = parseInt(countsMatch[2]!, 10);
        progress.conversationsIndexed = parseInt(countsMatch[3]!, 10);
        progress.conversationsSkipped = countsMatch[4] ? parseInt(countsMatch[4], 10) : 0;
        progress.messagesIndexed = parseInt(countsMatch[5]!, 10);
      }


      onProgress({ ...progress });
    });

    child.on('close', (code) => {
      if (code === 0) {
        progress.phase = 'done';
        onProgress({ ...progress });
        resolve(true);
      } else {
        // Extract meaningful error from stderr
        const errorLine = stderr.split('\n').find(line => line.includes('Error') || line.includes('error')) || stderr.trim();
        const errorMsg = errorLine ? errorLine.slice(0, 100) : `Exit code ${code}`;
        progress.phase = 'error';
        progress.errorMessage = errorMsg;
        onProgress({ ...progress });
        resolve(false);
      }
    });

    child.on('error', (err) => {
      progress.phase = 'error';
      progress.errorMessage = err.message;
      onProgress({ ...progress });
      resolve(false);
    });
  });
}
import { StatsContent } from './stats';
import {
  ResultRow,
  MatchesView,
  ConversationView,
  MessageDetailView,
  SourceBadge,
  ExportActionMenu,
  StatusToast,
  type SyncStatus,
} from '../components/index';
import { useExport, useNavigation, type NavigationViewMode } from '../hooks/index';
import {
  formatRelativeTime,
  formatTokenPair,
  getLineCountParts,
} from '../../utils/format';
import type { Conversation, SearchResponse, ConversationResult } from '../../schema/index';

// ASCII art logo
const LOGO = `
     _
  __| | _____  __
 / _\` |/ _ \\ \\/ /
| (_| |  __/>  <
 \\__,_|\\___/_/\\_\\
`.trim();

// Unified view mode includes home and stats in addition to navigation modes
type UnifiedViewMode = 'home' | 'stats' | NavigationViewMode;

// Help overlay component
function HelpOverlay({ width, height }: { width: number; height: number }) {
  if (width < 54 || height < 22) return (
    <Box width={width} flexDirection="column">
      <Text color="cyan" bold>Search filters</Text>
      <Text wrap="truncate">source:codex model:opus</Text>
      <Text wrap="truncate">file:auth.ts fix bug</Text>
      <Text dimColor wrap="truncate">Any key to close</Text>
    </Box>
  );
  const menuWidth = Math.min(50, width - 4);
  const innerWidth = menuWidth - 2;

  // Center the menu
  const leftPadding = Math.floor((width - menuWidth) / 2);
  const topPadding = Math.floor((height - 20) / 2);

  // Build each row with solid background (similar to ExportActionMenu)
  const buildRow = (content: string, bgColor: string = 'gray', fgColor: string = 'white') => {
    const padded = content.padEnd(innerWidth);
    return (
      <Text>
        <Text backgroundColor="gray" color="white">│</Text>
        <Text backgroundColor={bgColor as any} color={fgColor as any}>{padded}</Text>
        <Text backgroundColor="gray" color="white">│</Text>
      </Text>
    );
  };

  return (
    <Box
      position="absolute"
      marginLeft={leftPadding}
      marginTop={topPadding}
      width={menuWidth}
      flexDirection="column"
    >
      {/* Top border */}
      <Text backgroundColor="gray" color="white">
        {'┌' + '─'.repeat(innerWidth) + '┐'}
      </Text>

      {/* Title */}
      {buildRow(' Search Syntax', 'gray', 'cyan')}

      {/* Divider */}
      <Text backgroundColor="gray" color="white">
        {'├' + '─'.repeat(innerWidth) + '┤'}
      </Text>

      {/* Content */}
      {buildRow(' source:name  Filter by source')}
      {buildRow('   cursor, claude-code, codex, opencode', 'gray', 'whiteBright')}
      {buildRow(' ')}
      {buildRow(' model:name   Filter by model')}
      {buildRow('   opus, sonnet, gpt-4, etc.', 'gray', 'whiteBright')}
      {buildRow(' ')}
      {buildRow(' file:path    Filter by file path')}
      {buildRow('   auth.ts, src/components, etc.', 'gray', 'whiteBright')}

      {/* Divider */}
      <Text backgroundColor="gray" color="white">
        {'├' + '─'.repeat(innerWidth) + '┤'}
      </Text>

      {/* Examples */}
      {buildRow(' Examples', 'gray', 'white')}
      {buildRow('   source:codex', 'gray', 'whiteBright')}
      {buildRow('   file:auth.ts fix bug', 'gray', 'whiteBright')}
      {buildRow('   source:cursor file:components', 'gray', 'whiteBright')}

      {/* Divider */}
      <Text backgroundColor="gray" color="white">
        {'├' + '─'.repeat(innerWidth) + '┤'}
      </Text>

      {/* Footer */}
      {buildRow(' Press any key to close')}

      {/* Bottom border */}
      <Text backgroundColor="gray" color="white">
        {'└' + '─'.repeat(innerWidth) + '┘'}
      </Text>
    </Box>
  );
}

// First load screen - shown during initial sync
function FirstLoadScreen({
  width,
  height,
  progress,
  spinnerFrame,
}: {
  width: number;
  height: number;
  progress: FirstLoadSyncProgress;
  spinnerFrame: number;
}) {
  const logoLines = LOGO.split('\n');
  const spinner = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

  const getPhaseText = () => {
    switch (progress.phase) {
      case 'detecting': return 'Detecting sources...';
      case 'discovering': return `Discovering ${progress.currentSource || ''}...`;
      case 'extracting': {
        const source = progress.currentSource || '';
        if (progress.extractionProgress) {
          return `Extracting ${source} (${progress.extractionProgress.current}/${progress.extractionProgress.total})...`;
        }
        return `Extracting ${source} conversations...`;
      }
      case 'syncing': return `Syncing ${progress.currentSource || ''}...`;
      case 'indexing': return 'Building search index...';
      case 'enriching': return 'Generating titles...';
      case 'done': return 'Sync complete!';
      case 'error': return 'Sync failed';
      default: return 'Syncing...';
    }
  };

  const showCounts = progress.conversationsIndexed > 0 || progress.conversationsSkipped > 0 || progress.messagesIndexed > 0;

  if (height < 20 || width < 64) return (
    <Box width={width} height={height} flexDirection="column" paddingTop={Math.max(0, Math.floor((height - 4) / 2))}>
      {height >= 6 && <Text bold color="cyan">AgentDex</Text>}
      <Text wrap="truncate">{getPhaseText()}</Text>
    </Box>
  );
  return (
    <Box width={width} height={height} flexDirection="column" alignItems="center" paddingTop={Math.max(0, Math.floor((height - 18) / 2))}>
      <Box flexDirection="column" alignItems="center" marginBottom={2}>
        {logoLines.map((line, i) => (
          <Text key={i} color="cyan" bold>{line}</Text>
        ))}
      </Box>

      <Box marginBottom={1}>
        {progress.phase === 'done' ? (
          <Text color="green">✓ </Text>
        ) : progress.phase === 'error' ? (
          <Text color="red">✗ </Text>
        ) : (
          <Text color="cyan">{spinner[spinnerFrame]} </Text>
        )}
        <Text color="white">{getPhaseText()}</Text>
      </Box>

      {showCounts && (
        <Box marginBottom={1}>
          <Text color="gray">
            Projects: {progress.projectsProcessed}/{progress.projectsFound} |
            Conversations: {progress.conversationsIndexed}
            {progress.conversationsSkipped > 0 && ` (${progress.conversationsSkipped} empty skipped)`} |
            Messages: {progress.messagesIndexed}
          </Text>
        </Box>
      )}

      {progress.phase === 'error' && progress.errorMessage ? (
        <Box flexDirection="column" alignItems="center">
          <Text color="red">{progress.errorMessage}</Text>
          <Text color="gray" dimColor>Run "dex sync --force" to retry</Text>
        </Box>
      ) : (
        <Text color="gray">First run - indexing your conversations</Text>
      )}
    </Box>
  );
}

const ConversationListItem = React.memo(function ConversationListItem({
  conversation,
  isSelected,
  width,
  index,
}: {
  conversation: Conversation;
  isSelected: boolean;
  width: number;
  index: number;
}) {
  const timeStr = formatRelativeTime(conversation.updatedAt);
  const msgCount = conversation.messageCount;

  // Format index with consistent width (right-aligned)
  const indexStr = `${index + 1}.`;
  const indexWidth = 4; // "999." max

  // Calculate available width for title
  const prefixWidth = indexWidth + 1; // index + space
  const timeWidth = timeStr.length + 2;
  const maxTitleWidth = Math.max(20, width - prefixWidth - timeWidth - 4);

  const title = conversation.title.length > maxTitleWidth
    ? conversation.title.slice(0, maxTitleWidth - 1) + '…'
    : conversation.title;

  const tokenStr = formatTokenPair(
    conversation.totalInputTokens,
    conversation.totalOutputTokens,
    conversation.totalCacheCreationTokens,
    conversation.totalCacheReadTokens
  );
  const lineParts = getLineCountParts(
    conversation.totalLinesAdded,
    conversation.totalLinesRemoved
  );

  return (
    <Box flexDirection="column">
      <Text>
        <Text color={isSelected ? 'cyan' : 'gray'}>{indexStr.padStart(indexWidth)} </Text>
        <Text color={isSelected ? 'cyan' : 'white'} bold={isSelected}>
          {title}
        </Text>
        {'  '}
        <Text color="gray">{timeStr}</Text>
      </Text>
      <Box marginLeft={indexWidth + 1}>
        <SourceBadge source={conversation.source} />
        <Text color="gray"> · {msgCount} msgs</Text>
        {tokenStr && <Text color="gray"> · {tokenStr}</Text>}
        {lineParts && (
          <>
            <Text color="gray"> · </Text>
            <Text color="green">{lineParts.added}</Text>
            <Text color="gray">/</Text>
            <Text color="red">{lineParts.removed}</Text>
          </>
        )}
      </Box>
    </Box>
  );
});

function HomeScreen({
  width,
  height,
  searchQuery,
  syncStatus,
  conversationCount,
  isSearching,
  searchError,
}: {
  width: number;
  height: number;
  searchQuery: string;
  syncStatus: SyncStatus;
  conversationCount: number | null;
  isSearching: boolean;
  searchError: string | null;
}) {
  const logoLines = LOGO.split('\n');
  const boxWidth = Math.min(60, width - 4);
  const innerWidth = boxWidth - 4;

  const getStatusIndicator = () => {
    if (searchError) {
      return <Text color="yellow">⚠ {searchError}</Text>;
    }
    if (isSearching) {
      return <Text color="cyan">Searching...</Text>;
    }
    switch (syncStatus.phase) {
      case 'syncing':
        return <Text color="cyan">⟳ Syncing...</Text>;
      case 'done':
        if (conversationCount === 0) return <Text color="yellow">No supported conversations found</Text>;
        return syncStatus.newConversations && syncStatus.newConversations > 0
          ? <Text color="green">✓ {syncStatus.newConversations} new</Text>
          : <Text color="green">✓ Synced</Text>;
      case 'error':
        return <Text color="red">✗ {syncStatus.message}</Text>;
      default:
        // Show count only after loaded to avoid visual bounce
        return conversationCount !== null
          ? <Text color="gray">{conversationCount} conversations</Text>
          : <Text color="gray"> </Text>;
    }
  };

  if (height < 20 || width < 64) return (
    <Box width={width} height={height} flexDirection="column" paddingTop={Math.max(0, Math.floor((height - 4) / 2))}>
      {height >= 6 && <Text bold color="cyan">AgentDex</Text>}
      <Box flexShrink={0}>
        <Text color="cyan">› </Text>
        <Text>{cliTruncate(searchQuery, Math.max(1, width - 3), { position: 'start' })}</Text>
        <Text inverse> </Text>
      </Box>
      {height >= 4 && getStatusIndicator()}
      {height >= 3 && <Text dimColor wrap="truncate">↵ search · Tab recent · ? help · ^C quit</Text>}
    </Box>
  );
  return (
    <Box width={width} height={height} flexDirection="column" alignItems="center" paddingTop={Math.max(0, Math.floor((height - 18) / 2))}>
      <Box flexDirection="column" alignItems="center" marginBottom={2}>
        {logoLines.map((line, i) => (
          <Text key={i} color="cyan" bold>{line}</Text>
        ))}
        <Text color="gray">Search your coding conversations</Text>
      </Box>

      <Box flexDirection="column" alignItems="center" marginBottom={2}>
        <Box><Text color="gray">╭{'─'.repeat(boxWidth - 2)}╮</Text></Box>
        <Box>
          <Text color="gray">│ </Text>
          <Box width={innerWidth}>
            <Text>{cliTruncate(searchQuery, innerWidth - 1, { position: 'start' })}</Text>
            <Text color="cyan" inverse> </Text>
          </Box>
          <Text color="gray"> │</Text>
        </Box>
        <Box><Text color="gray">╰{'─'.repeat(boxWidth - 2)}╯</Text></Box>
      </Box>

      <Box marginBottom={2}>{getStatusIndicator()}</Box>

      <Box flexDirection="column" alignItems="center">
        <Box>
          <Text color="gray">Type to search · </Text>
          <Text color="white" bold>?</Text>
          <Text color="gray"> help · </Text>
          <Text color="white" bold>Tab</Text>
          <Text color="gray"> recent · </Text>
          <Text color="white" bold>^s</Text>
          <Text color="gray"> stats · </Text>
          <Text color="white" bold>^C</Text>
          <Text color="gray"> quit</Text>
        </Box>
      </Box>
    </Box>
  );
}

// In short terminals give the selected item the entire preview area.
function CompactSelection({ item, index, count, view, message, match, height }: {
  item?: ConversationResult;
  index: number;
  count: number;
  view: string;
  message?: { role: string; content: string };
  match: number;
  height: number;
}) {
  if (!item) return null;
  const hit = view === 'matches' ? item.matches[match] : item.bestMatch;
  const preview = view === 'conversation' ? message : hit;
  return (
    <Box height={height} flexDirection="column" overflow="hidden">
      <Text bold wrap="truncate">{index + 1}/{count} · {item.conversation.title}</Text>
      <Text dimColor wrap="truncate">{item.conversation.source} · {item.conversation.workspacePath}</Text>
      {view === 'matches' && <Text color="cyan">Match {match + 1}/{item.matches.length}</Text>}
      <Text>{preview?.content ? preview.role + ' · ' : ''}
        {view === 'conversation' ? message?.content : hit?.snippet || item.conversation.subtitle}</Text>
    </Box>
  );
}

function UnifiedApp() {
  const { exit } = useApp();
  const { width, height } = useScreenSize();

  // First load state - blocks UI until sync completes on first run
  const [isFirstLoad, setIsFirstLoad] = useState<boolean | null>(null); // null = checking
  const [firstLoadComplete, setFirstLoadComplete] = useState(false);
  const [firstLoadProgress, setFirstLoadProgress] = useState<FirstLoadSyncProgress>({
    phase: 'detecting',
    projectsFound: 0,
    projectsProcessed: 0,
    conversationsFound: 0,
    conversationsIndexed: 0,
    conversationsSkipped: 0,
    messagesIndexed: 0,
  });
  const [spinnerFrame, setSpinnerFrame] = useState(0);

  // Spinner animation for first load
  useEffect(() => {
    if (firstLoadComplete || firstLoadProgress.phase === 'done' || firstLoadProgress.phase === 'error') {
      return;
    }
    const timer = setInterval(() => {
      setSpinnerFrame((f) => (f + 1) % 10);
    }, 80);
    return () => clearInterval(timer);
  }, [firstLoadComplete, firstLoadProgress.phase]);

  // Data state
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [searchResults, setSearchResults] = useState<SearchResponse | null>(null);
  const [dbReady, setDbReady] = useState(false);
  const [conversationCount, setConversationCount] = useState<number | null>(null);

  // Input state
  const [searchQuery, setSearchQuery] = useState('');
  const [isSearching, setIsSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [showHelp, setShowHelp] = useState(false);

  // Sync state
  const [syncStatus, setSyncStatus] = useState<SyncStatus>({ phase: 'idle' });

  // High-level view mode (home, stats, or navigation modes)
  const [unifiedViewMode, setUnifiedViewMode] = useState<UnifiedViewMode>('home');

  // Layout calculations
  const compact = height < 17 || width < 64;
  const headerHeight = compact ? 1 : 3;
  const footerHeight = compact ? 1 : 2;
  const rowHeight = 5; // 3 content rows + marginBottom=2
  const availableHeight = Math.max(1, height - headerHeight - footerHeight);
  const visibleCount = Math.max(1, Math.floor(availableHeight / rowHeight));

  // Convert data to display items
  const displayItems: ConversationResult[] = useMemo(() => {
    if (searchResults) {
      return searchResults.results;
    }
    if (conversations.length > 0) {
      return conversations.map((conv) => ({
        conversation: conv,
        matches: [],
        bestMatch: {
          messageId: '',
          conversationId: conv.id,
          role: 'user' as const,
          content: '',
          snippet: '',
          highlightRanges: [] as [number, number][],
          score: 0,
          messageIndex: 0,
        },
        totalMatches: 0,
      }));
    }
    return [];
  }, [searchResults, conversations]);

  // Determine if we're in a navigation view
  const isInNavigationView = unifiedViewMode !== 'home' && unifiedViewMode !== 'stats';

  // Navigation hook
  const { state: navState, actions: navActions, expandedResult, handleNavigationInput } = useNavigation({
    displayItems,
    availableHeight,
    width,
    hasSearchResults: !!searchResults,
    onExitList: () => {
      setUnifiedViewMode('home');
      setSearchQuery('');
      setSearchResults(null);
    },
  });

  // Sync navigation hook's view mode with unified view mode
  useEffect(() => {
    if (isInNavigationView) {
      // Keep unified view mode in sync with navigation state
      if (navState.viewMode !== unifiedViewMode) {
        setUnifiedViewMode(navState.viewMode);
      }
    }
  }, [navState.viewMode, isInNavigationView, unifiedViewMode]);

  // Get current conversation for export
  const getCurrentConversation = useCallback((): Conversation[] => {
    if (navState.viewMode === 'conversation' || navState.viewMode === 'message' || navState.viewMode === 'matches') {
      const conv = expandedResult?.conversation;
      return conv ? [conv] : [];
    }
    if (navState.viewMode === 'list') {
      const conv = displayItems[navState.selectedIndex]?.conversation;
      return conv ? [conv] : [];
    }
    return [];
  }, [navState.viewMode, expandedResult, displayItems, navState.selectedIndex]);

  // Export hook
  const {
    exportMode,
    exportActionIndex,
    statusMessage,
    statusType,
    statusVisible,
    openExportMenu,
    handleExportInput,
  } = useExport({ getConversations: getCurrentConversation });

  // Background sync - runs after DB connection (only for subsequent loads)
  const syncStartedRef = useRef(false);
  const initStartedRef = useRef(false);
  const dbReadyPromiseRef = useRef<Promise<void> | null>(null);

  const startBackgroundSync = useCallback(() => {
    if (syncStartedRef.current) return;
    syncStartedRef.current = true;

    // Quick check if sync is needed (O(4) stat calls, no LanceDB)
    if (!quickNeedsSync()) {
      setSyncStatus({ phase: 'done' });

      return;
    }

    setSyncStatus({ phase: 'syncing', message: 'Syncing...' });

    // Run sync in separate child process to avoid blocking UI
    runSyncInBackground((result, error) => {
      if (result) {
        setConversationCount(result.newCount);
        setSyncStatus({ phase: 'done', newConversations: result.diff });
      } else {
        setSyncStatus({ phase: 'error', message: error || 'Sync failed' });
      }
    });
  }, []);

  // Start initialization - check if first load (no messages)
  useEffect(() => {
    if (initStartedRef.current) return;
    initStartedRef.current = true;

    // Share one readiness barrier with Enter and Tab. Opening Lance tables before
    // first sync finishes would pin the empty snapshot in this process.
    dbReadyPromiseRef.current = (async () => {
      const initial = quickNeedsSync() && await getMessageCountInBackground() === 0;
      setIsFirstLoad(initial);
      const synced = !initial || await runSyncBlocking(setFirstLoadProgress);
      await connect();
      const count = await conversationRepo.count();
      setConversationCount(count);
      setDbReady(true);
      if (!synced) setSyncStatus({ phase: 'error', message: 'Sync failed. Run dex sync for details.' });
      else if (initial) setSyncStatus({ phase: 'done', newConversations: count });
      else startBackgroundSync();
    })().catch(err => {
      setSyncStatus({ phase: 'error', message: err instanceof Error ? err.message : 'Cannot open index' });
      dbReadyPromiseRef.current = null;
    }).finally(() => setFirstLoadComplete(true));
  }, [startBackgroundSync]);

  // Wait for DB to be ready (returns immediately if already connected)
  const ensureDbReady = useCallback(async () => {
    if (dbReady) return;
    // Wait for the existing connection promise instead of starting a new one
    await dbReadyPromiseRef.current;
    if (!dbReadyPromiseRef.current) throw Error('Cannot open the index. Run dex status for details.');
  }, [dbReady]);

  // Load conversations when entering list view (DB should already be ready from goToList)
  useEffect(() => {
    if (unifiedViewMode === 'list' && dbReady && conversations.length === 0 && !searchResults) {
      conversationRepo.list({}).then(({ conversations: convs }) => setConversations(convs));
    }
  }, [unifiedViewMode, dbReady, conversations.length, searchResults]);

  // Parse filter prefixes from query (e.g., "source:codex model:opus file:auth.ts some text")
  const parseFilters = useCallback((query: string): {
    source?: string;
    model?: string;
    file?: string;
    textQuery: string;
  } => {
    let source: string | undefined;
    let model: string | undefined;
    let file: string | undefined;
    let remaining = query;

    // Extract source:value
    const sourceMatch = remaining.match(/\bsource:(\S+)/i);
    if (sourceMatch) {
      source = sourceMatch[1];
      remaining = remaining.replace(sourceMatch[0], '').trim();
    }

    // Extract model:value
    const modelMatch = remaining.match(/\bmodel:(\S+)/i);
    if (modelMatch) {
      model = modelMatch[1];
      remaining = remaining.replace(modelMatch[0], '').trim();
    }

    // Extract file:value
    const fileMatch = remaining.match(/\bfile:(\S+)/i);
    if (fileMatch) {
      file = fileMatch[1];
      remaining = remaining.replace(fileMatch[0], '').trim();
    }

    return { source, model, file, textQuery: remaining };
  }, []);

  // Execute search (supports filter prefixes like source:codex model:opus file:auth.ts)
  const executeSearch = useCallback(async (query: string) => {
    if (!query.trim()) return;
    setIsSearching(true);
    setSearchError(null);
    try {
      await ensureDbReady();

      const { source, model, file, textQuery } = parseFilters(query);

      const { response } = await findResults(textQuery, { file, source, model, limit: '50' });
      setSearchResults(response);

      setUnifiedViewMode('list');
      navActions.setSelectedIndex(0);
      navActions.setViewMode('list');
    } catch (err) {
      // Search failed - show the actual error
      const message = err instanceof Error ? err.message : 'Search failed';
      setSearchError(message);
    } finally {
      setIsSearching(false);
    }
  }, [navActions, ensureDbReady, parseFilters]);

  // Go to list view
  const goToList = useCallback(async () => {
    try {
      await ensureDbReady();
    } catch (error) {
      setSearchError((error as Error).message);
      return;
    }
    setUnifiedViewMode('list');
    navActions.setViewMode('list');
    navActions.setSelectedIndex(0);
  }, [navActions, ensureDbReady]);

  // Scroll offset for list view
  const scrollOffset = useMemo(() => {
    const maxOffset = Math.max(0, displayItems.length - visibleCount);
    if (navState.selectedIndex < visibleCount) return 0;
    return Math.min(navState.selectedIndex - visibleCount + 1, maxOffset);
  }, [navState.selectedIndex, visibleCount, displayItems.length]);

  const visibleItems = useMemo(() => {
    return displayItems.slice(scrollOffset, scrollOffset + visibleCount);
  }, [displayItems, scrollOffset, visibleCount]);

  // Show scroll indicator
  const totalItems = displayItems.length;
  const showingFrom = scrollOffset + 1;
  const showingTo = Math.min(scrollOffset + visibleCount, totalItems);
  const scrollIndicator = totalItems > visibleCount ? ` (${showingFrom}-${showingTo} of ${totalItems})` : '';

  // Get current query for display
  const activeQuery = searchResults ? searchQuery : '';

  useInput((input, key) => {
    // Handle export menu first
    if (handleExportInput(input, key)) {
      return;
    }

    // Handle help overlay - any key closes it
    if (showHelp) {
      setShowHelp(false);
      return;
    }

    // Quit from the list (but not from deeper views)
    if (input === 'q' && unifiedViewMode === 'list') {
      exit();
      return;
    }

    // Home view input handling
    if (unifiedViewMode === 'home') {
      if (key.escape) {
        setSearchQuery('');
        setSearchError(null);
        return;
      }
      if (input === '?' && !searchQuery) {
        setShowHelp(true);
        return;
      }
      if (key.tab) {
        goToList();
        return;
      }
      if (key.return) {
        if (searchQuery.trim()) {
          executeSearch(searchQuery);
        } else {
          goToList();
        }
        return;
      }
      if (key.backspace || key.delete) {
        setSearchQuery((q) => Array.from(q).slice(0, -1).join(''));
        setSearchError(null); // Clear error when typing
        return;
      }
      if (input === 's' && key.ctrl) {
        setUnifiedViewMode('stats');
        return;
      }
      if (key.ctrl && input === 'u') {
        setSearchQuery('');
        setSearchError(null);
        return;
      }
      // Ink removes the leading Escape from a bracketed paste.
      const paste = input.startsWith('[200~');
      if (input && !key.ctrl && (!key.meta || paste)) {
        const submit = !paste && /[\r\n]$/.test(input);
        const text = input.replace(/^\[200~/, '').replace(/\u001b\[201~$/, '')
          .replace(/[\r\n\t]+/g, ' ').replace(/[\p{Cc}]/gu, '');
        if (submit) {
          const query = (searchQuery + text).trim();
          setSearchQuery(query);
          if (query) executeSearch(query);
          else goToList();
          return;
        }
        setSearchQuery((q) => q + text);
        setSearchError(null); // Clear error when typing
        return;
      }
      return;
    }

    // Stats view - back to home
    if (unifiedViewMode === 'stats') {
      if (key.escape || input === 'q') {
        setUnifiedViewMode('home');
      }
      return;
    }

    // Export trigger - works in ALL navigation views
    if (input === 'e' && isInNavigationView) {
      openExportMenu();
      return;
    }

    // Navigation views - use shared hook
    if (isInNavigationView) {
      // Handle back from list specially to go to home
      if ((key.escape || key.backspace || key.delete) && navState.viewMode === 'list') {
        setUnifiedViewMode('home');
        setSearchQuery('');
        setSearchResults(null);
        navActions.resetNavigation();
        return;
      }

      if (handleNavigationInput(input, key)) {
        // Update unified view mode to match navigation state
        setUnifiedViewMode(navState.viewMode);
        return;
      }
    }
  });

  // First load screen - only show when confirmed first load (isFirstLoad === true)
  // Skip when still checking (isFirstLoad === null) - just show home screen
  if (isFirstLoad === true && !firstLoadComplete) {
    return (
      <FirstLoadScreen
        width={width}
        height={height}
        progress={firstLoadProgress}
        spinnerFrame={spinnerFrame}
      />
    );
  }

  // Home screen
  if (unifiedViewMode === 'home') {
    return (
      <Box width={width} height={height}>
        {(!showHelp || (width >= 54 && height >= 22)) && <HomeScreen
          width={width}
          height={height}
          searchQuery={searchQuery}
          syncStatus={syncStatus}
          conversationCount={conversationCount}
          isSearching={isSearching}
          searchError={searchError}
        />}
        {showHelp && <HelpOverlay width={width} height={height} />}
      </Box>
    );
  }

  // Stats dashboard
  if (unifiedViewMode === 'stats') {
    return (
      <StatsContent
        width={width}
        height={height}
        period={30}
        onBack={() => setUnifiedViewMode('home')}
      />
    );
  }

  return (
    <Box width={width} height={height} flexDirection="column">
      {compact ? (
        <Text bold color="cyan" wrap="truncate">
          {searchResults ? `${searchResults.totalConversations} results · ${searchQuery}` : 'Recent conversations'}
        </Text>
      ) : <Box flexDirection="column" marginBottom={1}>
        <Box paddingX={1}>
          <Text bold color="cyan">dex</Text>
          {searchResults ? (
            <>
              <Text color="gray"> / </Text>
              <Text color="white">{cliTruncate(searchQuery, Math.max(1, width - 37))}</Text>
              <Text color="gray"> — {searchResults.totalConversations} results</Text>
              {searchResults.searchMode && (
                <Text color="gray" dimColor> [{searchResults.searchMode}]</Text>
              )}
              <Text color="gray">{scrollIndicator}</Text>
            </>
          ) : (
            <>
              <Text color="gray"> — Recent conversations</Text>
              <Text color="gray">{scrollIndicator}</Text>
            </>
          )}
        </Box>
        <Box paddingX={1}>
          <Text color="gray">{'─'.repeat(Math.max(0, width - 2))}</Text>
        </Box>
      </Box>}

      {/* Content */}
      <Box flexDirection="column" flexGrow={1} paddingX={1}>
        {displayItems.length === 0 ? (
          <Box flexDirection="column" alignItems="center" justifyContent="center" height={availableHeight}>
            <Text color="gray">
              {searchResults ? 'No results found.' : 'No conversations yet.'}
            </Text>
            {!searchResults && (
              <Text color="gray">No supported conversations found. Check your local sources.</Text>
            )}
          </Box>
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
            query={activeQuery}
          />
        ) : compact ? (
          <CompactSelection
            item={displayItems[navState.selectedIndex]}
            index={navState.selectedIndex}
            count={displayItems.length}
            view={navState.viewMode}
            message={navState.combinedMessages[navState.selectedMessageIndex]}
            match={navState.expandedSelectedMatch}
            height={availableHeight}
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
            query={activeQuery}
            indexMap={navState.messageIndexMap}
            combinedMessageCount={navState.combinedMessages.length}
          />
        ) : searchResults ? (
          // Search results view
          visibleItems.map((item, idx) => {
            const actualIndex = scrollOffset + idx;
            if (!item?.conversation) return null;
            return (
              <ResultRow
                key={item.conversation.id}
                result={item}
                isSelected={actualIndex === navState.selectedIndex}
                width={width - 2}
                query={activeQuery}
                index={actualIndex}
              />
            );
          })
        ) : (
          // Recent conversations list
          visibleItems.map((item, idx) => {
            const actualIndex = scrollOffset + idx;
            if (!item?.conversation) return null;
            const isLast = idx === visibleItems.length - 1;
            return (
              <Box key={item.conversation.id} flexDirection="column">
                <ConversationListItem
                  conversation={item.conversation}
                  isSelected={actualIndex === navState.selectedIndex}
                  width={width - 2}
                  index={actualIndex}
                />
                {!isLast && <Box height={1} />}
              </Box>
            );
          })
        )}
      </Box>

      {compact ? (
        <Text dimColor wrap="truncate">j/k move · Enter open · Esc back</Text>
      ) : <Box flexDirection="column">
        <Box paddingX={1}>
          <Text color="gray">{'─'.repeat(Math.max(0, width - 2))}</Text>
        </Box>
        <Box paddingX={1}>
          <Text color="gray">
            {navState.viewMode === 'list' ? (
              <>
                <Text color="white" bold>e</Text>
                <Text color="gray"> export · </Text>
                <Text color="white" bold>j</Text>
                <Text color="gray">/</Text>
                <Text color="white" bold>k</Text>
                <Text color="gray"> nav · </Text>
                <Text color="white" bold>Enter</Text>
                <Text color="gray"> select · </Text>
                <Text color="white" bold>Esc</Text>
                <Text color="gray"> home · </Text>
                <Text color="white" bold>q</Text>
                <Text color="gray"> quit</Text>
              </>
            ) : navState.viewMode === 'conversation' ? (
              <>
                <Text color="white" bold>e</Text>
                <Text color="gray"> export · </Text>
                <Text color="white" bold>j</Text>
                <Text color="gray">/</Text>
                <Text color="white" bold>k</Text>
                <Text color="gray"> nav · </Text>
                <Text color="white" bold>Enter</Text>
                <Text color="gray"> full msg · </Text>
                <Text color="white" bold>Esc</Text>
                <Text color="gray"> back</Text>
              </>
            ) : navState.viewMode === 'message' ? (
              navState.toolNavigationMode ? (
                // Tool navigation mode
                <>
                  <Text color="cyan" bold>TOOLS </Text>
                  <Text color="white" bold>j</Text>
                  <Text color="gray">/</Text>
                  <Text color="white" bold>k</Text>
                  <Text color="gray"> nav tools · </Text>
                  <Text color="white" bold>Enter</Text>
                  <Text color="gray">/</Text>
                  <Text color="white" bold>Space</Text>
                  <Text color="gray"> expand · </Text>
                  <Text color="white" bold>Tab</Text>
                  <Text color="gray"> exit · </Text>
                  <Text color="white" bold>Esc</Text>
                  <Text color="gray"> back</Text>
                </>
              ) : (
                // Normal scroll mode
                <>
                  <Text color="white" bold>e</Text>
                  <Text color="gray"> export · </Text>
                  <Text color="white" bold>j</Text>
                  <Text color="gray">/</Text>
                  <Text color="white" bold>k</Text>
                  <Text color="gray"> scroll · </Text>
                  <Text color="white" bold>Tab</Text>
                  <Text color="gray"> tools · </Text>
                  <Text color="white" bold>n</Text>
                  <Text color="gray">/</Text>
                  <Text color="white" bold>p</Text>
                  <Text color="gray"> msg · </Text>
                  <Text color="white" bold>Esc</Text>
                  <Text color="gray"> back</Text>
                </>
              )
            ) : navState.viewMode === 'matches' ? (
              <>
                <Text color="white" bold>e</Text>
                <Text color="gray"> export · </Text>
                <Text color="white" bold>j</Text>
                <Text color="gray">/</Text>
                <Text color="white" bold>k</Text>
                <Text color="gray"> nav · </Text>
                <Text color="white" bold>Enter</Text>
                <Text color="gray"> view · </Text>
                <Text color="white" bold>Esc</Text>
                <Text color="gray"> back</Text>
              </>
            ) : null}
          </Text>
        </Box>
      </Box>}

      {/* Export action menu overlay */}
      {exportMode === 'action-menu' && (
        <ExportActionMenu
          selectedIndex={exportActionIndex}
          conversationCount={1}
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

export async function unifiedCommand(): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.log('Run `dex` in a terminal for interactive mode.');
    console.log('Use `dex list` or `dex search <query>` for non-interactive use.');
    return;
  }

  const app = withFullScreen(<UnifiedApp />);
  await app.start();
  await app.waitUntilExit();
  // The terminal has been restored. Native handles or a background sync
  // should not keep this interactive command alive after Ctrl+C or q.
  process.exit(0);
}
