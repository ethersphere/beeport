'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { useAccount, useChainId, usePublicClient, useWalletClient, useSwitchChain } from 'wagmi';
import { getWalletClient } from '@wagmi/core';
import { useConnectModal } from '@rainbow-me/rainbowkit';
import { config } from '@/app/wagmi';
import { createConfig, EVM, ChainId, ChainType, getChains, Chain } from '@lifi/sdk';
import { seedBackupAfterPurchase } from './IssuerStateSync';
import styles from './css/SwapComponent.module.css';
import { formatUnits } from 'viem';
import { getAddress } from 'viem';

import { ExecutionStatus, UploadStep } from './types';
import {
  GNOSIS_PRICE_ORACLE_ADDRESS,
  GNOSIS_PRICE_ORACLE_ABI,
  GNOSIS_BZZ_ADDRESS,
  DEFAULT_SWARM_CONFIG,
  STORAGE_OPTIONS,
  TIME_OPTIONS,
  DEFAULT_BEE_API_URL,
  DEFAULT_SLIPPAGE,
  MIN_SLIPPAGE_PERCENT,
  MAX_SLIPPAGE_PERCENT,
  MIN_TOKEN_BALANCE_USD,
  LIFI_API_KEY,
  FILE_SIZE_CONFIG,
  RELAY_ESTIMATE_DEBOUNCE_MS,
  RELAY_ESTIMATE_RETRY_MS,
} from './constants';

import HelpSection from './HelpSection';
import ErasureCodingDropdown from './ErasureCodingDropdown';
import StampListSection from './StampListSection';
import UploadHistorySection from './UploadHistorySection';
import SearchableChainDropdown from './SearchableChainDropdown';
import SearchableTokenDropdown from './SearchableTokenDropdown';
import StorageStampsDropdown from './StorageStampsDropdown';
import StorageDurationDropdown from './StorageDurationDropdown';

import {
  formatErrorMessage,
  toChecksumAddress,
  getGnosisPublicClient,
  perChunkBalanceForDays,
  setGnosisRpcUrl,
  fetchStampInfo,
  formatExpiryTime,
  getStampUsage,
  updateHistoryAfterTopUp,
} from './utils';
import { fetchChainState, stampUtilizationPercent, beeSupportsChunkStream } from './BeeApi';
import { useTimer } from './TimerUtils';

import {
  getRelayBridgeOnlyToBzzQuote,
  getRelayBuyStampQuote,
  RelayQuoteError,
  executeRelaySteps,
  parseRelayError,
} from './RelayQuotes';
import {
  deriveHotKey,
  clearHotKeysExcept,
  hasActiveHotKey,
  getCachedHotKeyAddress,
  setIgnoredUnreadableSocIndex,
  loadStampUsage,
  type DerivedHotKey,
} from './ClientStamping';
import {
  computeBatchId,
  topUpSelfCustodyBatchViaRegistry,
  saveSelfCustodyBatch,
  savePendingBatchPurchase,
  removePendingBatchPurchase,
  reconcileWalletBatches,
  getSelfCustodyBatches,
  markSelfCustodyBatchToppedUp,
} from './SelfCustodyBatch';
import { waitForGatewayBatchSync } from './GatewayChainSync';
import {
  checkBatchLiveness,
  checkTopUpEligibility,
  fetchBatchFromContract,
  StorageExpiredError,
  type TopUpEligibility,
} from './PostageContract';
import TopUpBlockedNotice from './TopUpBlockedNotice';
import { STAMPS_REGISTRY_V2_ADDRESS, STAMPS_REGISTRY_V2_ABI } from './constants';
import {
  uploadFileClientSide,
  manifestPathForFilename,
  uploadMultipleFilesClientSide,
  uploadFilesAsCollectionClientSide,
  StampNotReadyError,
  UnreadableIssuerBackupError,
  type MultiFileResult,
  type ChunkUploadTransport,
} from './ClientSideUpload';
import {
  extractArchiveToEntries,
  isExtractableArchive,
  buildSwarmIndexHtml,
  findRootIndexDocument,
  stripSingleRootFolder,
} from './FolderArchiveExtract';
import {
  processNFTCollectionClientSide,
  type NFTCollectionUploadResult,
} from './NFTCollectionClientSide';
import { generateAndUpdateNonce, formatDateEU } from './utils';
import { useTokenManagement } from './TokenUtils';
import { useBeeNodeHealth } from './BeeNodeHealth';
import { useSavedOption, isString, isFiniteNumber } from './useSavedOption';

// Self-custody success page may show a download/open link for any single
// uploaded file regardless of extension; "archive-aware" URL construction is
// no longer needed because we no longer special-case .zip / .tar.
const isArchiveFile = (filename?: string): boolean => {
  if (!filename) return false;
  return ['.zip', '.tar', '.gz', '.rar', '.7z', '.bz2', '.xz', '.lz4', '.zst'].some(ext =>
    filename.toLowerCase().endsWith(ext)
  );
};

/** Ask the primary Gnosis RPC, then one fallback, before giving up. */
async function readTopUpEligibility(batchId: string): Promise<TopUpEligibility> {
  const first = await checkTopUpEligibility(getGnosisPublicClient(0).client as any, batchId);
  if (first !== 'unknown') return first;
  return checkTopUpEligibility(getGnosisPublicClient(1).client as any, batchId);
}

function getFileReferenceUrl(beeApiUrl: string, reference: string, filename?: string): string {
  const base = beeApiUrl.endsWith('/') ? `${beeApiUrl}bzz/` : `${beeApiUrl}/bzz/`;
  const ref = reference.startsWith('0x') ? reference.slice(2) : reference;
  if (filename && !isArchiveFile(filename)) {
    return `${base}${ref}/${encodeURIComponent(filename)}`;
  }
  return `${base}${ref}/`;
}

/** A saved custom slippage is used only when it is inside the allowed range. */
const isSlippagePercent = (v: unknown): v is number =>
  isFiniteNumber(v) && v >= MIN_SLIPPAGE_PERCENT && v <= MAX_SLIPPAGE_PERCENT;

const FALLBACK_HISTORY_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Expiry for a new upload-history record. Uses the TTL from `GET /batches/{id}`
 * when the gateway gave one; otherwise 30 days. This is only a first guess:
 * the Files tab replaces it with the expiry it reads from the chain.
 */
function firstGuessExpiry(stampStatus: { batchTTL?: number } | null): number {
  if (stampStatus?.batchTTL && stampStatus.batchTTL > 0) {
    return Date.now() + stampStatus.batchTTL * 1000;
  }
  console.warn(
    '[UploadHistory] /batches gave no TTL; saving with a 30-day expiry until the Files tab reads the chain'
  );
  return Date.now() + FALLBACK_HISTORY_TTL_MS;
}

// Update the StampInfo interface to include the additional properties
interface StampInfo {
  batchID: string;
  utilization: number;
  usable: boolean;
  depth: number;
  amount: string;
  bucketDepth: number;
  exists: boolean;
  batchTTL: number;
  // Add the additional properties we're using
  totalSize?: string;
  usedSize?: string;
  remainingSize?: string;
  utilizationPercent?: number;
  createdDate?: string;
}

const SwapComponent: React.FC = () => {
  // Log version info on component initialization
  React.useEffect(() => {
    console.log(`
                               🐝 BEEPORT 🐝    
    ╔════════════════════════════════════════════════════════════════╗
    ║                         Version: 2.0.1                         ║
    ║                                                                ║
    ║            Multichain Swarm Upload & Stamp Manager             ║
    ║              https://github.com/ethersphere/beeport            ║
    ╚════════════════════════════════════════════════════════════════╝
    `);
  }, []);

  const { address, isConnected } = useAccount();
  const chainId = useChainId();
  const { switchChain } = useSwitchChain();
  const publicClient = usePublicClient();
  const { data: walletClient } = useWalletClient();
  const { openConnectModal } = useConnectModal();

  // Add state to track if component has mounted to prevent hydration mismatches
  const [hasMounted, setHasMounted] = useState(false);
  const [badgeLabel, setBadgeLabel] = useState<'LOCAL' | 'TEST' | 'BETA'>('BETA');
  const [isInitialized, setIsInitialized] = useState(false);
  const [selectedChainId, setSelectedChainId] = useState<number | null>(null);
  const [executionResult, setExecutionResult] = useState<any | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [currentPrice, setCurrentPrice] = useState<bigint | null>(null);
  /** Blocks per day of validity — from Bee `/chainstate` when available (v2.8.1+). */
  const [validityBlocksPerDay, setValidityBlocksPerDay] = useState(17280);
  const [selectedDays, setSelectedDays] = useState<number | null>(null);
  const [selectedDepth, setSelectedDepth] = useState(22);
  const [isNewStampCreated, setIsNewStampCreated] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  const [totalUsdAmount, setTotalUsdAmount] = useState<string | null>(null);
  const [availableChains, setAvailableChains] = useState<Chain[]>([]);
  const [isChainsLoading, setIsChainsLoading] = useState(true);
  const [liquidityError, setLiquidityError] = useState<boolean>(false);
  const [aggregatorDown, setAggregatorDown] = useState<boolean>(false);
  // The price service refused the last estimate for now (a limit or a server
  // problem). Each change of `priceRetry` asks for the estimate again.
  const [priceUnavailable, setPriceUnavailable] = useState<string | null>(null);
  const [priceRetry, setPriceRetry] = useState(0);
  const [insufficientFunds, setInsufficientFunds] = useState<boolean>(false);
  const [isPriceEstimating, setIsPriceEstimating] = useState(false);
  const [isDistributing, setIsDistributing] = useState(false);
  // True when an upload finished but the storage-state backup on Swarm could
  // not be saved: other browsers cannot continue this storage until it is.
  const [stateBackupFailed, setStateBackupFailed] = useState(false);
  const [statusMessage, setStatusMessage] = useState<ExecutionStatus>({
    step: '',
    message: '',
  });
  const [showOverlay, setShowOverlay] = useState(false);
  const [uploadStep, setUploadStep] = useState<UploadStep>('idle');
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [uploadProgress, setUploadProgress] = useState<number>(0);
  /** Live chunk transport once an upload session opens (`http` or `websocket`). */
  const [chunkUploadTransport, setChunkUploadTransport] =
    useState<ChunkUploadTransport | null>(null);
  /** Live socket count reported once a stream session opens. */
  const [liveStreamSocketCount, setLiveStreamSocketCount] = useState(0);
  /** Client-side Swarm erasure coding level (0=none … 4=paranoid). */
  const [redundancyLevel, setRedundancyLevel] = useState<number>(0);
  const [showStampList, setShowStampList] = useState(false);

  // Upload-mode toggles brought back from 1.1.x but reimplemented over the
  // self-custody pipeline (`ClientSideUpload.ts`) — every chunk + manifest
  // is still BMT-hashed and stamped locally, regardless of which mode is
  // active. See SWIP §Client-side stamping mode α.
  const [isMultipleFiles, setIsMultipleFiles] = useState(false);
  const [isFolderUpload, setIsFolderUpload] = useState(false);
  const [isWebpageUpload, setIsWebpageUpload] = useState(false);
  const [serveUncompressed, setServeUncompressed] = useState(true);
  const [isNFTCollection, setIsNFTCollection] = useState(false);
  const [multiFileResults, setMultiFileResults] = useState<MultiFileResult[]>([]);
  const [nftCollectionResult, setNftCollectionResult] =
    useState<NFTCollectionUploadResult | null>(null);

  // Approval options state — controls whether the BZZ approve issued by
  // `createSelfCustodyBatch` is exact-amount or infinite. The legacy
  // approve-against-Registry useEffect/handler is gone.
  const [approvalType, setApprovalType] = useState<'exact' | 'infinite'>('exact');
  const [showApprovalDropdown, setShowApprovalDropdown] = useState(false);
  const approvalDropdownRef = useRef<HTMLDivElement>(null);

  // ── Self-custody (SWIP §Client-side stamping, mode α) — always on ──────────
  // Batches are created via StampsRegistryV2 with `_owner = hotKeyAddress`;
  // the registry is `msg.sender` to Postage Stamp. Every chunk is BMT-hashed
  // and stamped locally before being POSTed to the Bee gateway.
  const [hotKey, setHotKey] = useState<DerivedHotKey | null>(null);
  const [cachedHotKeyAddress, setCachedHotKeyAddress] = useState<string | null>(null);

  // Close approval dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (
        approvalDropdownRef.current &&
        !approvalDropdownRef.current.contains(event.target as Node)
      ) {
        setShowApprovalDropdown(false);
      }
    };

    if (showApprovalDropdown) {
      document.addEventListener('mousedown', handleClickOutside);
    }

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [showApprovalDropdown]);

  const [isWalletLoading, setIsWalletLoading] = useState(true);
  const [postageBatchId, setPostageBatchId] = useState<string>('');
  const [topUpBatchId, setTopUpBatchId] = useState<string | null>(null);
  const [isTopUp, setIsTopUp] = useState(false);
  // Whether StampsRegistryV2 can top up this batch; null while the check runs.
  const [topUpEligibility, setTopUpEligibility] = useState<TopUpEligibility | null>(null);
  const [topUpCheckAttempt, setTopUpCheckAttempt] = useState(0);

  // Use the token management hook
  const {
    fromToken,
    setFromToken,
    selectedTokenInfo,
    setSelectedTokenInfo,
    availableTokens,
    tokenBalances,
    isTokensLoading,
    fetchTokensAndBalances,
    resetTokens,
  } = useTokenManagement(address, isConnected);

  // Custom node, custom RPC and custom slippage are saved in this browser, so
  // they survive a page load (the storage-card "Top Up" button does one).
  const {
    enabled: isCustomNode,
    setEnabled: setIsCustomNode,
    value: beeApiUrl,
    setValue: setBeeApiUrl,
  } = useSavedOption('beeport.customNode', DEFAULT_BEE_API_URL, isString);

  // Pre-upload Bee gateway health probe. We only poll while the upload UI is
  // visible (`uploadStep === 'ready'`). During an active upload the chunk POSTs
  // are themselves the most authoritative liveness signal, and during 'idle'
  // the user can't see the banner anyway, so polling is wasted bandwidth.
  const beeNodeHealth = useBeeNodeHealth(
    beeApiUrl,
    uploadStep === 'ready' || uploadStep === 'uploading'
  );

  const handleUploadTransport = useCallback(
    (transport: ChunkUploadTransport, info?: { streamSocketCount: number }) => {
      setChunkUploadTransport(transport);
      setLiveStreamSocketCount(
        transport === 'websocket' ? (info?.streamSocketCount ?? 0) : 0
      );
    },
    []
  );

  const [swarmConfig, setSwarmConfig] = useState(DEFAULT_SWARM_CONFIG);

  const {
    enabled: useCustomSlippage,
    setEnabled: setUseCustomSlippage,
    value: customSlippagePercent,
    setValue: setCustomSlippagePercent,
  } = useSavedOption('beeport.customSlippage', DEFAULT_SLIPPAGE, isSlippagePercent);

  const [showUploadHistory, setShowUploadHistory] = useState(false);

  const [activeDropdown, setActiveDropdown] = useState<string | null>(null);

  // Add states to track top-up completion
  const [topUpCompleted, setTopUpCompleted] = useState(false);
  const [topUpInfo, setTopUpInfo] = useState<{
    batchId: string;
    days: number;
    cost: string;
  } | null>(null);

  // Add state for original stamp info (used in top-ups)
  const [originalStampInfo, setOriginalStampInfo] = useState<StampInfo | null>(null);

  // Add a ref to track the current wallet client
  const currentWalletClientRef = useRef(walletClient);

  // Update the ref whenever walletClient changes
  useEffect(() => {
    currentWalletClientRef.current = walletClient;
  }, [walletClient]);

  // Reload cached hot-key address whenever the connected wallet changes.
  // We only persist the public address — the private key never leaves memory.
  useEffect(() => {
    if (!address) {
      // Sessions are keyed by wallet address, not by hot-key address.
      clearHotKeysExcept();
      setCachedHotKeyAddress(null);
      setHotKey(null);
      return;
    }
    const cached = getCachedHotKeyAddress(address);
    setCachedHotKeyAddress(cached);
    // Wallet switched: drop the sessions of every other wallet.
    clearHotKeysExcept(address);
    setHotKey(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [address]);

  /**
   * Ensure we have a usable hot key for the current wallet, prompting the
   * wallet to sign the canonical derivation message if necessary. Resulting
   * `hotKey` is cached in component state for the rest of the session.
   */
  const ensureHotKey = useCallback(async (): Promise<DerivedHotKey> => {
    if (!walletClient || !address) {
      throw new Error('Wallet not connected — cannot derive hot key');
    }
    if (!hasActiveHotKey(address)) {
      setStatusMessage({
        step: 'HotKey',
        message:
          'Please sign the message in your wallet to derive your self-custody storage key…',
      });
    }
    // Always route through deriveHotKey so idle-timeout expiry is respected
    // (React state may still hold a session whose workers were terminated).
    const derived = await deriveHotKey(walletClient, address as `0x${string}`);
    setHotKey(derived);
    setCachedHotKeyAddress(derived.address);
    return derived;
  }, [walletClient, address]);

  const { estimatedTime, setEstimatedTime, remainingTime, formatTime, resetTimer } =
    useTimer(statusMessage);

  // Add a ref for the abort controller
  const priceEstimateAbortControllerRef = useRef<AbortController | null>(null);

  // Add state for custom RPC
  // "Advanced mode" (Settings): shows technical details such as bucket stats.
  const [showAdvancedInfo, setShowAdvancedInfoState] = useState(false);
  useEffect(() => {
    try {
      setShowAdvancedInfoState(localStorage.getItem('beeport.advancedInfo') === '1');
    } catch {
      // storage unavailable: stay off
    }
  }, []);
  const setShowAdvancedInfo = useCallback((value: boolean) => {
    setShowAdvancedInfoState(value);
    try {
      localStorage.setItem('beeport.advancedInfo', value ? '1' : '0');
    } catch {
      // not persisted; applies for this visit
    }
  }, []);

  const {
    enabled: isCustomRpc,
    setEnabled: setIsCustomRpc,
    value: customRpcUrl,
    setValue: setCustomRpcUrl,
  } = useSavedOption('beeport.customRpc', '', isString);

  // Watch for changes to custom RPC URL settings and update global setting
  useEffect(() => {
    // Update the global RPC URL when custom RPC settings change
    setGnosisRpcUrl(isCustomRpc ? customRpcUrl : undefined);
  }, [isCustomRpc, customRpcUrl]);

  // Initial setup that runs only once to set the chain ID from wallet
  useEffect(() => {
    if (chainId && !isInitialized) {
      console.log('Initial chain setup with ID:', chainId);
      setSelectedChainId(chainId);
      setIsInitialized(true);
    }
  }, [chainId, isInitialized]);

  useEffect(() => {
    const init = async () => {
      setIsWalletLoading(true);
      if (isConnected && address && isInitialized) {
        setSelectedDays(null);
        resetTokens();
      }
      setIsWalletLoading(false);
    };

    init();
  }, [isConnected, address, isInitialized, resetTokens]);

  // Separate useEffect to fetch tokens after selectedChainId is updated
  useEffect(() => {
    if (selectedChainId && isInitialized) {
      console.log('Fetching tokens with chain ID:', selectedChainId);
      fetchTokensAndBalances(selectedChainId);
    }
  }, [selectedChainId, isInitialized, isConnected, address, fetchTokensAndBalances]);

  useEffect(() => {
    if (chainId && isInitialized) {
      // Only update selectedChainId if we've already initialized
      // This handles chain switching after initial load
      if (chainId !== selectedChainId) {
        console.log('Chain changed from', selectedChainId, 'to', chainId);
        setSelectedChainId(chainId);
        setSelectedDays(null);
        resetTokens();
      }
    }
    // selectedChainId intentionally omitted - we only want to respond to chainId changes
    // Including it would cause the effect to run twice when chains differ
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chainId, isInitialized, resetTokens]);

  // This useEffect will be moved after initializeLiFi declaration

  useEffect(() => {
    const fetchChains = async () => {
      try {
        setIsChainsLoading(true);
        const chains = await getChains({ chainTypes: [ChainType.EVM] });
        setAvailableChains(chains);
        console.log('✅ Loaded chains:', chains.length);
      } catch (error) {
        console.error('❌ Error fetching chains:', error);
        // Fallback: set some basic chains if LiFi fails
        setAvailableChains([]);
      } finally {
        setIsChainsLoading(false);
      }
    };

    // Only fetch chains on client side
    if (typeof window !== 'undefined') {
      fetchChains();
    }
  }, []);

  // This useEffect will be moved after updateSwarmBatchInitialBalance declaration

  useEffect(() => {
    if (!isConnected || !address || !fromToken) return;
    setTotalUsdAmount(null);
    setLiquidityError(false);
    setAggregatorDown(false);
    setPriceUnavailable(null);
    setIsPriceEstimating(true);
    let timer: ReturnType<typeof setTimeout> | undefined;

    // Cancel any previous price estimate operations
    if (priceEstimateAbortControllerRef.current) {
      console.log('Cancelling previous price estimate');
      priceEstimateAbortControllerRef.current.abort();
    }

    // Create a new abort controller for this run
    priceEstimateAbortControllerRef.current = new AbortController();
    const abortSignal = priceEstimateAbortControllerRef.current.signal;

    const updatePriceEstimate = async () => {
      if (!selectedChainId || !address) return;

      // Reset insufficient funds state at the beginning of new price estimation
      setInsufficientFunds(false);
      setLiquidityError(false);
      setAggregatorDown(false);

      try {
        const bzzAmount = calculateTotalAmount().toString();
        const isOnGnosis = selectedChainId === ChainId.DAI;
        const isFromBzz =
          !!fromToken && getAddress(fromToken) === getAddress(GNOSIS_BZZ_ADDRESS);
        const isPureGnosisBzzPath = isOnGnosis && isFromBzz;

        console.log('🔍 Price estimation:', {
          bzzAmount: formatUnits(BigInt(bzzAmount), 16),
          selectedDays,
          stampSize:
            STORAGE_OPTIONS.find(option => option.depth === selectedDepth)?.size || 'Unknown',
          selectedChainId,
          fromToken,
          path:
            isPureGnosisBzzPath && isTopUp ? 'top-up-direct' : 'relay-one-shot',
        });

        // Top-up on Gnosis with BZZ already held: cost is just BZZ (no Relay).
        // New stamps always go through Relay one-shot (including Gnosis+BZZ).
        let totalAmountUSD: number;
        if (isPureGnosisBzzPath && isTopUp) {
          if (selectedTokenInfo?.priceUSD) {
            const bzzInTokenUnits = Number(formatUnits(BigInt(bzzAmount), 16));
            totalAmountUSD = bzzInTokenUnits * Number(selectedTokenInfo.priceUSD);
          } else {
            totalAmountUSD = 0;
          }
        } else {
          // One-shot Relay buy-stamp quote. Mirrors the *real* tx the user
          // will sign (bridge + executor runs `txs` against StampsRegistryV2),
          // so the displayed price equals what they'll actually pay.
          const calcInitialBalance = currentPrice
            ? perChunkBalanceForDays(
                BigInt(currentPrice),
                validityBlocksPerDay,
                selectedDays || 1,
                !isTopUp
              )
            : 0n;
          const calcDepth =
            isTopUp && originalStampInfo ? originalStampInfo.depth : selectedDepth;
          const quote = await getRelayBuyStampQuote({
            selectedChainId,
            fromToken,
            address,
            bzzAmount,
            hotKeyAddress:
              (cachedHotKeyAddress as `0x${string}` | null) ??
              ('0x0000000000000000000000000000000000000001' as `0x${string}`),
            initialBalancePerChunk: calcInitialBalance,
            depth: calcDepth,
            bucketDepth: parseInt(swarmConfig.swarmBatchBucketDepth, 10),
            nonce: swarmConfig.swarmBatchNonce,
            immutable_: !!swarmConfig.swarmBatchImmutable,
            approvalType,
            setEstimatedTime: () => {},
            isForEstimation: true,
            slippagePercent: useCustomSlippage ? customSlippagePercent : undefined,
          });
          totalAmountUSD = quote.totalAmountUSD;
        }

        if (abortSignal.aborted) return;
        console.log(`💰 Self-custody bridge estimate: $${totalAmountUSD.toFixed(2)}`);

        // If operation was aborted, don't continue
        if (abortSignal.aborted) {
          console.log('Price estimate aborted');
          return;
        }

        setTotalUsdAmount(totalAmountUSD.toString());

        // Check if user has enough funds
        if (selectedTokenInfo) {
          const tokenBalanceInUsd =
            Number(formatUnits(selectedTokenInfo.amount || 0n, selectedTokenInfo.decimals)) *
            Number(selectedTokenInfo.priceUSD);

          console.log('User token balance in USD:', tokenBalanceInUsd);
          console.log('Required amount in USD:', totalAmountUSD);

          // Set insufficient funds flag if cost exceeds available balance
          setInsufficientFunds(totalAmountUSD > tokenBalanceInUsd);
        }
      } catch (error) {
        // Only update error state if not aborted
        if (!abortSignal.aborted) {
          console.error('Error estimating price:', error);
          setTotalUsdAmount(null);

          if (error instanceof RelayQuoteError && error.temporary) {
            setPriceUnavailable(error.message);
            timer = setTimeout(() => setPriceRetry(n => n + 1), RELAY_ESTIMATE_RETRY_MS);
            return;
          }

          // Parse Relay-specific errors for better error categorization
          const { userMessage, errorCode } = parseRelayError(error);

          if (errorCode) {
            console.error('🚨 Relay Price Estimation Error:', {
              errorCode,
              userMessage,
              originalError: error,
            });
          }

          // Check for specific error types
          const isNoRoutesError =
            errorCode === 'NO_SWAP_ROUTES_FOUND' ||
            errorCode === 'NO_QUOTES' ||
            errorCode === 'NO_INTERNAL_SWAP_ROUTES_FOUND';

          const isLiquidityError =
            errorCode === 'INSUFFICIENT_LIQUIDITY' || errorCode === 'SWAP_IMPACT_TOO_HIGH';

          if (isNoRoutesError) {
            console.log('No routes available for this swap');
            setAggregatorDown(true);
          } else if (isLiquidityError) {
            console.log('Liquidity issue detected');
            setLiquidityError(true);
          } else {
            // Fallback to checking error message for legacy compatibility
            const errorMessage = error instanceof Error ? error.message : String(error);
            const isLegacyNotFoundError =
              errorMessage.includes('404') ||
              errorMessage.includes('Not Found') ||
              errorMessage.includes('No available quotes for the requested transfer') ||
              errorMessage.includes('NotFoundError');

            if (isLegacyNotFoundError) {
              console.log('Legacy: No quotes available');
              setAggregatorDown(true);
            } else {
              setLiquidityError(true);
            }
          }
        }
      } finally {
        // Only update loading state if not aborted
        if (!abortSignal.aborted) {
          setIsPriceEstimating(false);
        }
      }
    };

    if (selectedDays) {
      timer = setTimeout(updatePriceEstimate, RELAY_ESTIMATE_DEBOUNCE_MS);
    } else {
      // If no days selected, still reset the loading state
      setIsPriceEstimating(false);
    }

    // Cleanup: abort any pending operations when the effect is cleaned up
    return () => {
      clearTimeout(timer);
      if (priceEstimateAbortControllerRef.current) {
        priceEstimateAbortControllerRef.current.abort();
        priceEstimateAbortControllerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [swarmConfig.swarmBatchTotal, priceRetry]);

  // Initialize LiFi function
  const initializeLiFi = useCallback(() => {
    // Create new config instead of modifying existing one
    createConfig({
      integrator: 'Swarm',
      apiKey: LIFI_API_KEY,
      providers: [
        EVM({
          getWalletClient: async () => {
            // Use the ref instead of the direct walletClient
            const client = currentWalletClientRef.current;
            if (!client) throw new Error('Wallet client not available');
            return client;
          },
          switchChain: async chainId => {
            if (switchChain) {
              switchChain({ chainId });
            }
            // Get a fresh wallet client for the new chain
            try {
              // Wait briefly for the chain to switch
              await new Promise(resolve => setTimeout(resolve, 500));
              // Create a new wallet client with the specified chainId
              const client = await getWalletClient(config, { chainId });
              // Update our ref
              currentWalletClientRef.current = client;
              return client;
            } catch (error) {
              console.error('Error getting wallet client:', error);
              if (currentWalletClientRef.current) return currentWalletClientRef.current;
              throw new Error('Failed to get wallet client for the new chain');
            }
          },
        }),
      ],
    });
  }, [switchChain]);

  useEffect(() => {
    if (isConnected && publicClient && walletClient) {
      // Reinitialize LiFi whenever the wallet changes
      initializeLiFi();
    } else {
    }
  }, [isConnected, publicClient, walletClient, address, initializeLiFi]);

  // Self-custody mode does its own BZZ approve + createBatch directly against
  // the upstream Postage Stamp contract (`createSelfCustodyBatch`). The legacy
  // Registry-side allowance flow is gone.

  useEffect(() => {
    if (!beeApiUrl) return;
    void fetchChainState(beeApiUrl).then(state => {
      if (state?.minimumValidityBlocks && state.minimumValidityBlocks > 0) {
        setValidityBlocksPerDay(state.minimumValidityBlocks);
      }
      if (state?.currentPrice && state.currentPrice > 0n) {
        setCurrentPrice(prev => prev ?? state.currentPrice!);
      }
    });
  }, [beeApiUrl]);

  // This useEffect will be moved after fetchCurrentPrice declaration

  const fetchCurrentPrice = useCallback(async () => {
    // Get RPC info outside try block for error logging
    const { client, rpcUrl } = getGnosisPublicClient(0);

    try {
      // Try primary RPC (custom/env or first fallback)
      const price = await client.readContract({
        address: GNOSIS_PRICE_ORACLE_ADDRESS as `0x${string}`,
        abi: GNOSIS_PRICE_ORACLE_ABI,
        functionName: 'currentPrice',
      });

      if (price === null || price === undefined) {
        console.log('Oracle returned empty data, using fallback price: 65000');
        setCurrentPrice(BigInt(65000));
        return;
      }

      console.log('Price fetched from oracle:', price);
      setCurrentPrice(BigInt(price));
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      console.error(`Primary RPC (${rpcUrl}) failed:`, errorMsg.split('.')[0]);

      // Try with a different RPC as fallback
      try {
        const { client: fallbackClient, rpcUrl: fallbackRpcUrl } = getGnosisPublicClient(1);
        const fallbackPrice = await fallbackClient.readContract({
          address: GNOSIS_PRICE_ORACLE_ADDRESS as `0x${string}`,
          abi: GNOSIS_PRICE_ORACLE_ABI,
          functionName: 'currentPrice',
        });

        console.log('Price fetched from fallback RPC:', fallbackPrice);
        setCurrentPrice(BigInt(fallbackPrice));
      } catch (fallbackError) {
        const { rpcUrl: fallbackRpcUrl } = getGnosisPublicClient(1);
        const fallbackErrorMsg =
          fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
        console.error(`Fallback RPC (${fallbackRpcUrl}) failed:`, fallbackErrorMsg.split('.')[0]);
        console.log('Using final fallback price: 65000');
        setCurrentPrice(BigInt(65000)); // Final fallback price
      }
    }
  }, []);

  useEffect(() => {
    // Execute price fetching when wallet connects
    fetchCurrentPrice();
  }, [isConnected, address, fetchCurrentPrice]);

  const updateSwarmBatchInitialBalance = useCallback(() => {
    if (currentPrice !== null) {
      const totalPricePerDuration = perChunkBalanceForDays(
        BigInt(currentPrice),
        validityBlocksPerDay,
        selectedDays || 1,
        !isTopUp
      );

      // Calculate total amount based on whether this is a top-up or new batch
      let depthToUse: number;

      if (isTopUp && originalStampInfo) {
        // For top-ups, use the original depth from the stamp
        depthToUse = originalStampInfo.depth;
      } else {
        // For new batches, use the selected depth
        depthToUse = selectedDepth;
      }

      const totalAmount = totalPricePerDuration * BigInt(2 ** depthToUse);

      setSwarmConfig(prev => ({
        ...prev,
        swarmBatchInitialBalance: totalPricePerDuration.toString(),
        swarmBatchTotal: totalAmount.toString(),
      }));
    }
  }, [
    currentPrice,
    selectedDays,
    isTopUp,
    originalStampInfo,
    selectedDepth,
    validityBlocksPerDay,
  ]);

  // Move the useEffect that was causing declaration order issues
  useEffect(() => {
    if (!selectedDays || selectedDays === 0) {
      setTotalUsdAmount(null);
      setSwarmConfig(DEFAULT_SWARM_CONFIG);
      return;
    }

    if (!currentPrice) return;

    try {
      updateSwarmBatchInitialBalance();
    } catch (error) {
      console.error('Error calculating total cost:', error);
      setTotalUsdAmount(null);
      setSwarmConfig(DEFAULT_SWARM_CONFIG);
    }
  }, [currentPrice, selectedDays, selectedDepth, updateSwarmBatchInitialBalance]);

  const calculateTotalAmount = () => {
    const price = currentPrice || 0n; // Use 0n as default if currentPrice is null
    const totalPricePerDuration = perChunkBalanceForDays(
      price,
      validityBlocksPerDay,
      selectedDays || 1,
      !isTopUp
    );

    // Use the appropriate depth based on whether this is a top-up
    let depthToUse: number;

    if (isTopUp && originalStampInfo) {
      // For top-ups, use the original depth from the stamp
      depthToUse = originalStampInfo.depth;
    } else {
      // For new batches, use the selected depth
      depthToUse = selectedDepth;
    }

    return totalPricePerDuration * BigInt(2 ** depthToUse);
  };

  const handleDepthChange = (newDepth: number) => {
    setSelectedDepth(newDepth);
    setSwarmConfig(prev => ({
      ...prev,
      swarmBatchDepth: newDepth.toString(),
    }));
  };

  /**
   * Switch the connected wallet to Gnosis and return a fresh walletClient
   * bound to that chain. Throws if the user rejects or wagmi can't deliver
   * a Gnosis client within a reasonable window.
   */
  const ensureWalletOnGnosis = useCallback(async (): Promise<{
    walletClient: any;
    publicClient: any;
  }> => {
    if (selectedChainId === ChainId.DAI && walletClient && publicClient) {
      return { walletClient, publicClient };
    }
    if (!switchChain) {
      throw new Error('Wallet does not support chain switching');
    }
    setStatusMessage({
      step: 'SwitchChain',
      message: 'Switching wallet to Gnosis chain…',
    });
    await new Promise<void>((resolve, reject) => {
      switchChain(
        { chainId: ChainId.DAI },
        {
          onSuccess: () => resolve(),
          onError: err => reject(err),
        }
      );
    });
    // Give wagmi/RainbowKit a moment to refresh the wallet/public client refs.
    await new Promise(r => setTimeout(r, 1200));
    const gnosisWalletClient = await getWalletClient(config, { chainId: ChainId.DAI });
    const gnosisPublicClient = getGnosisPublicClient().client;
    if (!gnosisWalletClient) throw new Error('Failed to obtain Gnosis wallet client');
    return { walletClient: gnosisWalletClient, publicClient: gnosisPublicClient };
  }, [selectedChainId, walletClient, publicClient, switchChain]);

  /**
   * Self-custody buy path (SWIP §Client-side stamping, mode α).
   *
   * New batches always go through a one-shot Relay buy via
   * {@link getRelayBuyStampQuote} (including Gnosis + BZZ). Relay bridges/swaps
   * to BZZ on Gnosis and the executor runs `BZZ.approve` +
   * `createSelfCustodyBatch` on {@link STAMPS_REGISTRY_V2_ADDRESS} with
   * `_owner = hotKey` — one wallet prompt, no Sushi/router or manual approve.
   *
   * Top-ups still use registry `topUpBatch` (optionally after a Relay bridge
   * to BZZ when the wallet is not already on Gnosis with BZZ).
   *
   * `batchId = keccak256(STAMPS_REGISTRY_V2_ADDRESS, nonce)` is deterministic
   * client-side because the registry is always `msg.sender` to PostageStamp.
   */
  const handleSelfCustodyBuy = async (updatedConfig: any) => {
    if (!address || !publicClient || !walletClient || selectedChainId === null) return;
    // For the error messages: what has already happened when a step fails.
    let purchaseBatchId: string | undefined;
    let boughtBzzForTopUp = false;
    try {
      const derived = await ensureHotKey();

      const isOnGnosis = selectedChainId === ChainId.DAI;
      const isFromBzz =
        !!fromToken && getAddress(fromToken) === getAddress(GNOSIS_BZZ_ADDRESS);
      const isPureGnosisBzzPath = isOnGnosis && isFromBzz;

      // Top-up path — keep the existing two-step approve + topUp flow on
      // whichever path makes sense. We still route through the registry so
      // any indexers/UIs can tie the top-up back to the original wallet.
      if (isTopUp && topUpBatchId && originalStampInfo) {
        const topUpLiveness = await checkBatchLiveness(
          getGnosisPublicClient().client as any,
          topUpBatchId
        );
        if (topUpLiveness.liveness === 'expired') {
          throw new StorageExpiredError(topUpBatchId, 'topup');
        }
        const totalBzzNeeded = updatedConfig.swarmBatchTotal as string;

        // For non-Gnosis or non-BZZ origin we still need to first get BZZ
        // into the wallet (top-ups currently don't have a one-shot quote
        // because the registry's `topUpBatch` is permissionless and small;
        // if the user's already on Gnosis with BZZ this is a no-op).
        if (!isPureGnosisBzzPath) {
          setStatusMessage({
            step: 'Quoting',
            message: 'Quoting bridge to BZZ on Gnosis…',
          });

          const { relayQuoteResponse, totalAmountUSD } = await getRelayBridgeOnlyToBzzQuote({
            selectedChainId,
            fromToken,
            address,
            bzzAmount: totalBzzNeeded,
            slippagePercent: useCustomSlippage ? customSlippagePercent : undefined,
          });

          setStatusMessage({
            step: 'Bridge',
            message: `Bridging to BZZ on Gnosis (~$${totalAmountUSD.toFixed(2)})…`,
          });

          await executeRelaySteps(
            relayQuoteResponse,
            walletClient,
            publicClient,
            setStatusMessage,
            () => {
              console.log('🚀 Self-custody top-up bridge tx confirmed');
            }
          );
          boughtBzzForTopUp = true;
        }

        const { walletClient: gnosisWallet, publicClient: gnosisPublic } =
          await ensureWalletOnGnosis();

        const topUpPerChunk = BigInt(updatedConfig.swarmBatchInitialBalance);
        const totalForUi = calculateTopUpAmount(originalStampInfo.depth);
        await topUpSelfCustodyBatchViaRegistry({
          walletClient: gnosisWallet,
          publicClient: gnosisPublic,
          walletAddress: address as `0x${string}`,
          batchId: (topUpBatchId.startsWith('0x')
            ? topUpBatchId
            : `0x${topUpBatchId}`) as `0x${string}`,
          topUpAmountPerChunk: topUpPerChunk,
          depth: originalStampInfo.depth,
          approvalType,
          onStatus: msg => setStatusMessage({ step: 'SelfCustody', message: msg }),
        });

        setPostageBatchId(topUpBatchId as string);
        setTopUpCompleted(true);
        setTopUpInfo({
          batchId: topUpBatchId as string,
          days: selectedDays || 0,
          cost: totalUsdAmount || '0',
        });
        setStatusMessage({
          step: 'Complete',
          message: 'Batch Topped Up Successfully',
          isSuccess: true,
        });
        if (address && topUpBatchId && selectedDays) {
          updateHistoryAfterTopUp(topUpBatchId, selectedDays, address);
        }
        if (address) {
          markSelfCustodyBatchToppedUp(address, topUpBatchId);
        }
        void totalForUi;
        return;
      }

      if (isTopUp) {
        // Top-up mode without the original batch info: never buy a new batch.
        throw new Error('Top-up batch details are not loaded — nothing was charged.');
      }

      // ── New batch path ──────────────────────────────────────────────────────
      const initialBalancePerChunk = BigInt(updatedConfig.swarmBatchInitialBalance);
      const depth = parseInt(updatedConfig.swarmBatchDepth, 10);
      const bucketDepth = parseInt(updatedConfig.swarmBatchBucketDepth, 10);
      const nonce = updatedConfig.swarmBatchNonce as `0x${string}` | string;
      const immutable_ = !!updatedConfig.swarmBatchImmutable;

      // batchId is deterministic for both sub-paths (registry as msg.sender),
      // so we can pre-compute it and persist immediately on success without
      // needing to parse Relay's response or the multicaller's tx logs.
      const predictedBatchId = computeBatchId(STAMPS_REGISTRY_V2_ADDRESS, nonce);
      purchaseBatchId = predictedBatchId.toLowerCase();

      // Record the purchase BEFORE paying. If the Relay status poll fails or
      // times out after the user has paid, the batch can still be found again
      // (see reconcileWalletBatches) instead of being lost.
      savePendingBatchPurchase({
        batchId: predictedBatchId as `0x${string}`,
        walletAddress: address,
        hotKeyAddress: derived.address,
        depth,
        bucketDepth,
        totalAmount: updatedConfig.swarmBatchTotal as string,
        immutableFlag: immutable_,
        timestamp: Math.floor(Date.now() / 1000),
      });

      let createBatchTxHash: `0x${string}` | undefined;
      // Block number at which the batch became visible on-chain. For the Relay
      // path we don't know which block the multicaller's tx mined in, so we
      // snapshot the Gnosis chain tip the moment our verifier first returns
      // true — the gateway must be at least this block to see the batch.
      let createBatchBlockNumber: bigint | undefined;

      // Always Relay one-shot — including Gnosis+BZZ. No separate Sushi/router
      // or manual approve+createSelfCustodyBatch wallet prompts.
      {
        setStatusMessage({
          step: 'Quoting',
          message: 'Quoting one-shot buy via Relay…',
        });

        const totalBzzNeeded = updatedConfig.swarmBatchTotal as string;
        const { relayQuoteResponse, totalAmountUSD } = await getRelayBuyStampQuote({
          selectedChainId,
          fromToken,
          address,
          bzzAmount: totalBzzNeeded,
          hotKeyAddress: derived.address,
          initialBalancePerChunk,
          depth,
          bucketDepth,
          nonce,
          immutable_,
          approvalType,
          slippagePercent: useCustomSlippage ? customSlippagePercent : undefined,
        });

        setStatusMessage({
          step: 'Bridge',
          message: `Buying storage via Relay (~$${totalAmountUSD.toFixed(2)})…`,
        });

        // On-chain success oracle. Relay's `/intents/status` sometimes
        // returns `fallback`/`refunded` even when the destination call
        // landed (observed on the Sushi-on-Gnosis route — `BatchCreated`
        // is emitted but Relay still tags the order as fallback because
        // it sweeps a tiny refund of unused inventory back on the origin
        // chain). The monitor uses this verifier as a false-positive
        // guard before throwing a refund error.
        // CRITICAL: must use a Gnosis-bound client. The wagmi `publicClient`
        // tracks whichever chain the user is currently connected to (e.g.
        // Base for cross-chain), where the registry address has no code —
        // calling `batchAttribution` there returns `0x` and viem throws
        // `ContractFunctionZeroDataError`. The on-chain end state we want
        // to observe is *always* on Gnosis regardless of origin.
        const { client: gnosisClient } = getGnosisPublicClient();
        const verifyOnChainSuccess = async () => {
          // `batchAttribution(bytes32) view returns (address wallet, address
          // hotKeyOwner, uint96 createdAt)` — viem returns this as a
          // positional tuple `[wallet, hotKeyOwner, createdAt]` (the auto-
          // generated getter for our `mapping(bytes32 => Attribution)`).
          // wallet is the zero address until `createSelfCustodyBatch` runs.
          const result = (await gnosisClient.readContract({
            address: STAMPS_REGISTRY_V2_ADDRESS as `0x${string}`,
            abi: STAMPS_REGISTRY_V2_ABI,
            functionName: 'batchAttribution',
            args: [predictedBatchId as `0x${string}`],
          })) as readonly [string, string, bigint];
          const wallet = result?.[0];
          const visible =
            typeof wallet === 'string' &&
            wallet.toLowerCase() !== '0x0000000000000000000000000000000000000000';
          if (visible && createBatchBlockNumber === undefined) {
            // First positive verification — the registry now sees the batch
            // on-chain. Snapshot the current tip as the lower bound the
            // upload-time gateway-sync wait will need to reach. We can't
            // read the tx's actual mined block (we never see the multicaller's
            // tx hash), so this conservative ceiling is the best we have.
            try {
              createBatchBlockNumber = await gnosisClient.getBlockNumber();
            } catch (err) {
              console.warn(
                'Failed to snapshot Gnosis tip after Relay verification:',
                err
              );
            }
          }
          return visible;
        };

        await executeRelaySteps(
          relayQuoteResponse,
          walletClient,
          publicClient,
          setStatusMessage,
          () => {
            console.log('🚀 Relay one-shot buy tx confirmed');
          },
          verifyOnChainSuccess
        );

        // Relay can report success before the verifier ever ran, which left
        // the block number unset. The batch exists by now, so the current tip
        // is a safe upper bound for the gateway-sync wait before uploads.
        if (createBatchBlockNumber === undefined) {
          try {
            createBatchBlockNumber = await gnosisClient.getBlockNumber();
          } catch (err) {
            console.warn('Failed to snapshot Gnosis tip after Relay success:', err);
          }
        }
      }

      console.log('🔑 Self-custody batch created via registry', predictedBatchId);
      setPostageBatchId(
        predictedBatchId.startsWith('0x') ? predictedBatchId.slice(2) : predictedBatchId
      );

      // Persist for the "Your Stamps" UI. The Bee gateway eventually picks
      // up the registry batch from the chain, but localStorage is what makes
      // the entry visible immediately — the registry's `getWalletBatchIds`
      // can also be used to repopulate after a wipe.
      saveSelfCustodyBatch(address, {
        batchId: predictedBatchId,
        walletAddress: address,
        hotKeyAddress: derived.address,
        depth,
        bucketDepth,
        totalAmount: updatedConfig.swarmBatchTotal,
        timestamp: Math.floor(Date.now() / 1000),
        immutableFlag: immutable_,
        createBatchTxHash,
        createBatchBlockNumber:
          createBatchBlockNumber !== undefined
            ? Number(createBatchBlockNumber)
            : undefined,
        createdVia: 'registry',
      });
      removePendingBatchPurchase(predictedBatchId);
      // Save the first (empty) state backup to Swarm in the background, so
      // another browser with this wallet can upload to the storage before
      // this one has uploaded anything.
      void seedBackupAfterPurchase({
        beeApiUrl,
        hotKey: derived,
        batchId: predictedBatchId,
        depth,
        createdAtBlock: createBatchBlockNumber,
      });

      setStatusMessage({
        step: 'Complete',
        message: 'Self-custody storage created. Ready when the Bee gateway indexes it.',
        isSuccess: true,
        warning:
          'When you start your first upload we will wait for the gateway to index this batch before sending chunks. This usually takes a few seconds on Gnosis.',
      });
      setIsNewStampCreated(true);
      setUploadStep('ready');
    } catch (err) {
      console.error('Self-custody buy failed:', err);
      if (parseRelayError(err).errorCode === 'USER_REJECTED') {
        if (boughtBzzForTopUp) setShowOverlay(true);
        setStatusMessage({
          step: 'Cancelled',
          message: 'You cancelled the request in your wallet',
          warning: boughtBzzForTopUp
            ? 'The BZZ for this top-up is already in your wallet on Gnosis. To use it, select Gnosis and BZZ, then top up again.'
            : undefined,
        });
        setIsLoading(false);
        return;
      }
      const showFailure = (message: string, error: string) => {
        // Open the dialog again if the user closed it while the payment was in
        // progress: a failure must be seen.
        setShowOverlay(true);
        setStatusMessage({ step: 'Error', message, error, isError: true });
        setIsLoading(false);
      };
      if (err instanceof StorageExpiredError) {
        showFailure('This storage has expired', err.message);
        return;
      }
      if (err instanceof RelayQuoteError) {
        // The quote comes before any payment.
        showFailure(
          isTopUp ? 'Top-up failed' : 'Purchase failed',
          `${err.message} Nothing was charged.`
        );
        return;
      }
      if (isTopUp) {
        showFailure(
          'Top-up failed',
          formatErrorMessage(err) +
            '\n\nIf you were charged, check the expiry date of this storage and your BZZ balance on Gnosis before you try again.'
        );
        return;
      }
      // The purchase may have landed even though the wait failed. Look on
      // chain; a batch that exists is added to "Your Stamps". Check for this
      // purchase only: the sync can also add older batches of the wallet.
      let recovered = false;
      if (purchaseBatchId) {
        setStatusMessage({ step: 'Checking', message: 'Checking the purchase on chain…' });
        try {
          await reconcileWalletBatches(address, getGnosisPublicClient().client as any);
          recovered = getSelfCustodyBatches(address).some(
            b => b.batchId.toLowerCase() === purchaseBatchId
          );
        } catch {
          // best effort
        }
      }
      if (recovered) {
        showFailure(
          'The purchase finished on chain, but confirmation failed. Your storage is now in Your Self-Custody Storage.',
          formatErrorMessage(err)
        );
      } else {
        showFailure(
          'Self-custody batch creation failed',
          formatErrorMessage(err) +
            '\n\nIf you were charged, wait a few minutes and open Your Self-Custody Storage: a purchase that finished on chain appears there.'
        );
      }
    }
  };

  const handleSwap = async () => {
    if (!isConnected || !address || !publicClient || !walletClient || selectedChainId === null) {
      console.error('Wallet not connected, clients not available, or chain not selected');
      return;
    }

    // A top-up must never fall through to the new-batch path. Without the
    // original batch's depth we cannot price or execute the top-up.
    if (isTopUp && topUpBatchId && !originalStampInfo) {
      const { liveness } = await checkBatchLiveness(
        getGnosisPublicClient().client as any,
        topUpBatchId
      );
      setStatusMessage(
        liveness === 'expired'
          ? {
              step: 'Error',
              message: 'This storage has expired',
              error: new StorageExpiredError(topUpBatchId, 'topup').message,
              isError: true,
            }
          : {
              step: 'Error',
              message: 'Could not load the batch to top up',
              error:
                'The batch details are not available yet (gateway and chain lookup failed). ' +
                'Nothing was charged. Reload the page and try again.',
              isError: true,
            }
      );
      setShowOverlay(true);
      return;
    }

    // Reset the timer when starting a new transaction
    resetTimer();

    // Use the utility function to generate and update the nonce
    const updatedConfig = generateAndUpdateNonce(swarmConfig, setSwarmConfig);

    // IMPORTANT: Ensure the updatedConfig has the latest calculated values
    // This fixes the BZZ amount mismatch between price estimation and execution
    if (currentPrice !== null && selectedDays) {
      const totalPricePerDuration = perChunkBalanceForDays(
        BigInt(currentPrice),
        validityBlocksPerDay,
        selectedDays,
        !isTopUp
      );

      // Calculate total amount based on whether this is a top-up or new batch
      let depthToUse: number;
      if (isTopUp && originalStampInfo) {
        // For top-ups, use the original depth from the stamp
        depthToUse = originalStampInfo.depth;
      } else {
        // For new batches, use the selected depth
        depthToUse = selectedDepth;
      }

      const totalAmount = totalPricePerDuration * BigInt(2 ** depthToUse);

      // Update the config with the latest calculated values
      updatedConfig.swarmBatchInitialBalance = totalPricePerDuration.toString();
      updatedConfig.swarmBatchTotal = totalAmount.toString();
      updatedConfig.swarmBatchDepth = depthToUse.toString();
    }

    // The batch ID for self-custody is `keccak256(hotKeyAddress, nonce)` and is
    // computed inside `createSelfCustodyBatch`; no pre-calculation here.

    setIsLoading(true);
    setShowOverlay(true);
    setUploadStep('idle');
    setStatusMessage({
      step: 'Initialization',
      message: 'Preparing transaction...',
    });

    try {
      const selectedToken = availableTokens?.tokens[selectedChainId]?.find(token => {
        try {
          return toChecksumAddress(token.address) === toChecksumAddress(fromToken);
        } catch (error) {
          console.error('Error comparing token addresses:', error);
          return false;
        }
      });
      if (!selectedToken || !selectedToken.address) {
        throw new Error('Selected token not found');
      }

      // Check again right before any signature or payment: the registry reverts
      // a top-up of a batch it does not know, after the user has bought BZZ.
      if (isTopUp && topUpBatchId) {
        const eligibility = await readTopUpEligibility(topUpBatchId);
        if (eligibility !== 'registered') {
          setTopUpEligibility(eligibility);
          dismissStatusOverlay();
          return;
        }
      }

      setStatusMessage({ step: 'Calculation', message: 'Calculating amounts...' });

      // Self-custody only. The helper bridges/swaps to BZZ on Gnosis when
      // needed, switches the wallet to Gnosis, and calls the upstream Postage
      // Stamp contract directly with `_owner = hotKeyAddress`.
      await handleSelfCustodyBuy(updatedConfig);
    } catch (error) {
      console.error('An error occurred:', error);
      const { userMessage, errorCode } = parseRelayError(error);
      if (errorCode) {
        console.error('🚨 Relay Error Details:', { errorCode, userMessage, originalError: error });
      }
      setStatusMessage({
        step: 'Error',
        message: 'Execution failed',
        error: userMessage || formatErrorMessage(error),
        isError: true,
      });
      setIsLoading(false);
    }
  };

  const handleGetStarted = () => {
    if (openConnectModal) {
      openConnectModal();
    }
  };

  const saveUploadReference = (
    reference: string,
    postageBatchId: string,
    expiryDate: number,
    filename?: string,
    isWebpageUpload?: boolean,
    fileSize?: number,
    isFolderUpload?: boolean,
    redundancyLevel?: number
  ) => {
    if (!address) return;

    const savedHistory = localStorage.getItem('uploadHistory');
    const history = savedHistory ? JSON.parse(savedHistory) : {};

    const addressHistory = history[address] || [];
    addressHistory.unshift({
      reference,
      timestamp: Date.now(),
      filename,
      stampId: postageBatchId,
      expiryDate,
      isWebpageUpload,
      fileSize,
      isFolderUpload,
      ...(redundancyLevel !== undefined ? { redundancyLevel } : {}),
    });

    history[address] = addressHistory;
    localStorage.setItem('uploadHistory', JSON.stringify(history));
  };

  // Helper function to format file size
  const formatFileSize = (bytes: number): string => {
    if (bytes === 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let size = bytes;
    let unitIndex = 0;

    while (size >= 1024 && unitIndex < units.length - 1) {
      size /= 1024;
      unitIndex++;
    }

    // Round to 1 decimal place for MB and above, no decimals for B and KB
    const rounded = unitIndex >= 2 ? Math.round(size * 10) / 10 : Math.round(size);
    return `${rounded} ${units[unitIndex]}`;
  };

  /**
   * Total bytes across the current selection — single file, multi-file
   * batch or a folder archive. Used by the size-warning UI and the upload
   * gate, so it MUST track every selection mode rather than just
   * `selectedFile.size` (which would be 0 for multi-file mode).
   */
  const getTotalFileSize = (): number => {
    if ((isMultipleFiles || isFolderUpload) && selectedFiles.length > 0) {
      return selectedFiles.reduce((total, file) => total + file.size, 0);
    }
    return selectedFile?.size || 0;
  };

  const hasVeryLargeFiles = (): boolean => {
    const threshold = FILE_SIZE_CONFIG.largeFileThresholdGB * 1024 * 1024 * 1024;
    if ((isMultipleFiles || isFolderUpload) && selectedFiles.length > 0) {
      return selectedFiles.some(file => file.size > threshold);
    }
    return (selectedFile?.size || 0) > threshold;
  };

  const exceedsMaximumUploadSize = (): boolean => {
    const maxSizeBytes = FILE_SIZE_CONFIG.maximumFileGB * 1024 * 1024 * 1024;
    return getTotalFileSize() > maxSizeBytes;
  };

  /**
   * Resolve the real depth of the batch an upload targets. The stamper's
   * maxSlot depends on it, so it must come from the batch itself — never from
   * leftover top-up state or the buy form. Order: Postage Stamp contract →
   * locally stored batch entry → top-up info for the same batch → selected
   * depth (set by the stamp list from the batch's own depth).
   */
  const resolveUploadDepth = async (batchIdHex: string): Promise<number> => {
    const id = batchIdHex.toLowerCase();
    // Refuse expired storage before anything else (and before the wallet is
    // asked to sign): Bee would only answer "invalid batch id".
    const { liveness, depth: chainDepth } = await checkBatchLiveness(
      getGnosisPublicClient().client as any,
      id
    );
    if (liveness === 'expired') throw new StorageExpiredError(id, 'upload');
    if (liveness === 'active' && chainDepth !== undefined) return chainDepth;
    if (liveness === 'unknown') {
      console.warn('[upload] On-chain batch lookup failed, using local data');
    }
    const stored = address
      ? getSelfCustodyBatches(address).find(b => b.batchId.toLowerCase() === id)
      : undefined;
    if (stored) return stored.depth;
    const topUpId = topUpBatchId?.toLowerCase();
    if (isTopUp && originalStampInfo && topUpId && (topUpId === id || `0x${topUpId}` === id)) {
      return originalStampInfo.depth;
    }
    return selectedDepth;
  };

  /**
   * Self-custody upload path (SWIP §Client-side stamping, mode α).
   *
   * BMT-chunks the file in this browser tab, signs every per-chunk stamp
   * locally with the hot key, and POSTs each pre-stamped chunk to a key-less
   * Bee gateway via /chunks. The gateway never sees the hot key.
   */
  const handleSelfCustodyUpload = async (file: File) => {
    if (!postageBatchId || !walletClient || !publicClient || !address) return;
    setIsLoading(true);
    setShowOverlay(true);
    setUploadStep('uploading');
    setChunkUploadTransport(null);
    setLiveStreamSocketCount(0);
    setIsNewStampCreated(false);
    setUploadProgress(0);
    setStatusMessage({ step: 'Uploading', message: 'Preparing upload…' });

    try {
      const batchIdHex = postageBatchId.startsWith('0x')
        ? (postageBatchId as `0x${string}`)
        : (`0x${postageBatchId}` as `0x${string}`);
      const depthForUpload = await resolveUploadDepth(batchIdHex);
      const derived = await ensureHotKey();

      // Self-custody batches are owned by the hot key on-chain — Bee's
      // `/stamps/:id` endpoint always 404s here, so the legacy "poll until
      // usable" flow doesn't apply. What *does* still matter is the gateway's
      // own chain-sync: it can only validate our presigned stamps once its
      // batchstore has indexed past the `createBatch` block. Wait for that
      // explicitly when we know the block number; otherwise fall through to
      // the optimistic path and let the first chunk POST be the test.
      const storedBatchEntry = getSelfCustodyBatches(address).find(
        b => b.batchId.toLowerCase() === batchIdHex.toLowerCase()
      );
      const targetBlockNumber =
        storedBatchEntry?.createBatchBlockNumber !== undefined
          ? BigInt(storedBatchEntry.createBatchBlockNumber)
          : null;

      if (targetBlockNumber !== null) {
        setStatusMessage({
          step: 'Uploading',
          message: 'Waiting for Bee gateway to index your new batch…',
        });
        try {
          const syncResult = await waitForGatewayBatchSync(
            beeApiUrl,
            targetBlockNumber,
            {
              onStatus: ({ gatewayBlock, targetBlock, attempts }) => {
                if (gatewayBlock === null) return;
                if (gatewayBlock >= targetBlock) return;
                setStatusMessage({
                  step: 'Uploading',
                  message: `Gateway syncing… block ${gatewayBlock} / ${targetBlock} (probe ${attempts})`,
                });
              },
            }
          );
          if (syncResult === 'timeout') {
            console.warn(
              `[ClientSideUpload] Gateway did not reach block ${targetBlockNumber} within deadline; proceeding optimistically.`
            );
          } else if (syncResult === 'unknown') {
            console.info(
              '[ClientSideUpload] Gateway does not expose /chainstate; proceeding optimistically.'
            );
          }
        } catch (err) {
          // `waitForGatewayBatchSync` only rejects on AbortSignal, which we
          // don't pass here — but be defensive so a future refactor doesn't
          // surface this as a hard upload failure.
          console.warn('Gateway sync wait failed unexpectedly:', err);
        }
      }

      setStatusMessage({
        step: 'Uploading',
        message: 'Chunking and stamping locally — this never leaves your browser.',
      });
      setIsDistributing(false);

      const uploadParamsBase = {
        file,
        batchId: batchIdHex,
        hotKey: derived,
        depth: depthForUpload,
        beeApiUrl,
        isWebsite: false,
        onUploadTransport: handleUploadTransport,
        redundancyLevel,
      };

      setStateBackupFailed(false);
      const result = await uploadFileClientSide({
        ...uploadParamsBase,
        onProgress: (processed, total) => {
          const pct = Math.min(99, Math.round((processed / Math.max(total, 1)) * 100));
          setUploadProgress(pct);
          if (pct >= 99) setIsDistributing(true);
        },
        onStatus: msg => setStatusMessage({ step: 'Uploading', message: msg }),
      });

      setUploadProgress(100);
      const refHex = result.reference.startsWith('0x')
        ? result.reference.slice(2)
        : result.reference;
      console.log('🎉 Self-custody upload complete', {
        reference: refHex,
        fileChunks: result.fileChunkCount,
        manifestChunks: result.manifestChunkCount,
        elapsedMs: result.elapsedMs.toFixed(0),
        chunksPerSecond: result.averageChunksPerSecond.toFixed(1),
        retries: result.retryCount,
        protocol: result.detectedHttpProtocol ?? 'unknown',
        concurrency: result.effectiveConcurrency,
        transport: result.uploadTransport ?? 'http',
      });

      // SOC issuer-state backup runs in the background now (deferred off the
      // critical path — see ClientSideUpload.ts). Observe it for logging
      // only; the user has already been told the upload is complete.
      result.issuerStateSocPromise
        .then(soc => {
          if (soc) {
            console.info('[Self-custody] SOC issuer-state backup completed', soc);
          } else {
            setStateBackupFailed(true);
          }
        })
        .catch(() => {
          // Already console.warn'd inside the promise body. Swallow here so
          // it doesn't surface as an unhandled rejection.
        });

      // Verify the manifest is actually retrievable from the gateway. Bee
      // accepted every chunk POST, but a quick GET /bzz/<ref>/ confirms the
      // root chunk is indexed and the manifest deserialises cleanly. This
      // closes the "did the file really land?" question post-upload.
      let retrievable: 'yes' | 'no' | 'unknown' = 'unknown';
      try {
        const verifyRes = await fetch(`${beeApiUrl}/bzz/${refHex}/`, {
          method: 'HEAD',
          signal: AbortSignal.timeout(10_000),
        });
        retrievable = verifyRes.ok ? 'yes' : 'no';
        console.log(
          `🔍 Retrieval probe HEAD /bzz/${refHex.slice(0, 8)}…/ → ${verifyRes.status} ${verifyRes.statusText}`
        );
      } catch (probeErr) {
        console.warn('Retrieval probe failed:', probeErr);
      }

      // History first, so a failure in the display work below cannot drop it.
      // The Files tab replaces this expiry with the one it reads from the chain.
      try {
        saveUploadReference(
          refHex,
          postageBatchId,
          Date.now() + FALLBACK_HISTORY_TTL_MS,
          result.filename,
          false,
          file.size,
          false,
          redundancyLevel
        );
      } catch (err) {
        console.warn('Failed to save upload to history:', err);
      }
      // Stamp display: utilization comes from the persisted issuer state
      // (`loadStampUsage`); depth and amount from local batch metadata.
      try {
        const displayDepth = storedBatchEntry?.depth ?? depthForUpload;
        const displayBucket = storedBatchEntry?.bucketDepth ?? 16;
        const totalSizeString =
          STORAGE_OPTIONS.find(o => o.depth === displayDepth)?.size ?? `depth ${displayDepth}`;
        const localUsage = await loadStampUsage(batchIdHex, displayDepth);
        const rawUtilization = localUsage?.maxBucketUsed ?? 0;
        const realUtilizationPercent = getStampUsage(
          rawUtilization,
          displayDepth,
          displayBucket
        );
        setUploadStampInfo({
          batchID: batchIdHex,
          utilization: rawUtilization,
          usable: true,
          depth: displayDepth,
          amount: storedBatchEntry?.totalAmount ?? '0',
          bucketDepth: displayBucket,
          exists: true,
          batchTTL: 0,
          totalSize: totalSizeString,
          usedSize:
            localUsage != null ? `${realUtilizationPercent.toFixed(1)}%` : '—',
          remainingSize:
            localUsage != null
              ? `${(100 - Math.min(100, realUtilizationPercent)).toFixed(1)}%`
              : '—',
          utilizationPercent:
            localUsage != null ? realUtilizationPercent : undefined,
          createdDate: formatDateEU(new Date()),
        });
      } catch (err) {
        console.warn('Self-custody post-upload bookkeeping failed:', err);
      }

      const retrievalSuffix =
        retrievable === 'yes'
          ? ' ✓ verified retrievable'
          : retrievable === 'no'
            ? ' ⚠ chunks accepted but gateway could not retrieve yet — try in a few seconds'
            : ' (retrieval probe inconclusive)';

      // Compact one-line diagnostic appended to the success message. Helps
      // users (and us, on bug reports) tell "fast gateway" from "slow
      // gateway" at a glance, and gives us a benchmark to compare future
      // optimisations against.
      const totalChunks = result.fileChunkCount + result.manifestChunkCount;
      const elapsedSec = result.elapsedMs / 1000;
      const protoLabel = result.detectedHttpProtocol
        ? result.detectedHttpProtocol.toUpperCase()
        : 'HTTP';
      const retriesLabel = result.retryCount > 0 ? `, ${result.retryCount} retries` : '';
      const diagnosticSuffix =
        ` · ${totalChunks} chunks in ${elapsedSec.toFixed(1)}s ` +
        `(${result.averageChunksPerSecond.toFixed(0)}/s, ${protoLabel} ×${result.effectiveConcurrency}${retriesLabel})`;

      setStatusMessage({
        step: 'Complete',
        message:
          `Upload Successful. Reference: ${refHex.slice(0, 6)}...${refHex.slice(-4)}` +
          retrievalSuffix +
          diagnosticSuffix,
        isSuccess: true,
        reference: refHex,
        filename: result.filename,
      });
      setUploadStep('complete');
      setSelectedDays(null);
      setIsDistributing(false);
      setIsLoading(false);
      // Same long auto-close as the legacy upload path; the user can also
      // close manually via the success screen's Close button.
      setTimeout(() => {
        setUploadStep('idle');
        setShowOverlay(false);
        setIsLoading(false);
        setUploadProgress(0);
      }, 900000);
    } catch (err) {
      console.error('Self-custody upload failed:', err);
      const translated = translateSelfCustodyUploadError(err);
      setStatusMessage({
        step: 'Error',
        message:
          err instanceof StampNotReadyError ? 'Storage not ready yet' : translated.message,
        error:
          err instanceof StampNotReadyError ? translated.message : translated.detail,
        warning: translated.warning,
        ignoreBackup: translated.ignoreBackup,
        isError: true,
      });
      // Keep the upload overlay open so the error banner is visible.
      setUploadStep('ready');
      setUploadProgress(0);
      setIsDistributing(false);
      setIsLoading(false);
    }
  };

  /**
   * Label for the upload button while no chunk has been sent yet (0%). Without
   * this the button reads "Uploading... 0.0%" while the app is really waiting
   * for the gateway to see a new stamp or syncing stamp state.
   */
  const uploadWaitLabel = (message: string, progress: number): string | null => {
    if (progress > 0) return null;
    const m = message.toLowerCase();
    if (
      m.includes('waiting for bee gateway') ||
      m.includes('gateway syncing') ||
      m.includes('verifying storage readiness') ||
      m.includes('recognize your new storage')
    ) {
      return 'Waiting for storage to be usable...';
    }
    if (m.includes('another device') || m.includes('issuer state') || m.includes('swarm for')) {
      return 'Syncing storage state...';
    }
    return null;
  };

  /**
   * Translate the most common Bee gateway error messages into something an
   * end user can act on, instead of the bare `error: failed to push chunk:
   * stamp signature does not recover…` string Bee returns. Shared by every
   * self-custody upload variant (single file / multi-file / collection /
   * NFT).
   *
   * Returns:
   *   - `message`: primary headline (banner title / status box).
   *   - `warning`: optional follow-up with what to do next.
   *   - `detail`: optional technical line (shown under the headline).
   *   - `transient`: gateway/batch not ready yet — same file selection, retry.
   *   - `keepUploadFormOpen`: stay on the upload form with file(s) selected
   *     (e.g. per-bucket full — user may switch stamp or change files).
   */
  const translateSelfCustodyUploadError = (
    err: unknown
  ): {
    message: string;
    warning?: string;
    detail?: string;
    transient?: boolean;
    keepUploadFormOpen?: boolean;
    ignoreBackup?: { batchId: string; index: number };
  } => {
    if (err instanceof StampNotReadyError) {
      // The most common case for a freshly-created batch — the gateway's
      // chain listener simply hasn't caught up to our `createBatch` block
      // yet. The uploader's readiness probe already retried for ~2 min
      // before bubbling this up, so the gateway is unusually slow OR
      // misconfigured (wrong PostageStamp contract address, RPC issues,
      // etc.). Telling the user "wait a few seconds" when they just
      // watched a 2 min spinner would feel like a lie — be honest.
      return {
        message:
          'The Bee gateway still has not indexed your new batch after waiting 2 minutes.',
        warning:
          'This usually means the gateway is slow to poll its RPC, or it is configured to watch a different PostageStamp contract. Wait another minute and click Upload again — your file selection is preserved. If it keeps failing, check the gateway URL and try a different one.',
        transient: true,
      };
    }

    const raw = err instanceof Error ? err.message : String(err);
    const lower = raw.toLowerCase();

    // Bee 2.8.4+ refuses a write (POST /chunks, POST /soc) from a page on
    // another origin, unless the gateway's Bee lists that origin (or `*`) in
    // `cors-allowed-origins`. Retrying cannot help, so say who must act.
    if (lower.includes('cross origin request not allowed')) {
      const site = typeof window !== 'undefined' ? window.location.origin : 'this site';
      return {
        message: 'The Bee gateway refuses uploads from this site',
        warning: `The gateway answered 403 "cross origin request not allowed". Bee 2.8.4 and newer refuse uploads from a website on another address than the gateway, unless the gateway lists the website in the cors-allowed-origins setting of Bee. The upload stopped. Use a gateway that allows ${site}, or ask the gateway operator to add it.`,
        detail: raw,
      };
    }

    // Raised BEFORE any chunk is sent (newer backup found but unreadable), so
    // the file is NOT on the network yet — do not use the "already uploaded" text.
    if (err instanceof StorageExpiredError) {
      return {
        message: 'This storage has expired',
        warning:
          'Its paid time ran out and the network removed it. Files stored with it are deleted over time. Buy new storage to upload.',
        detail: err.message,
      };
    }

    if (err instanceof UnreadableIssuerBackupError) {
      return {
        message: 'Upload stopped: storage backup unreadable',
        warning:
          'The newest backup of this storage on Swarm cannot be read (a missing chunk or a different wallet key). Nothing was uploaded. Retry first. If it keeps failing and no other device uploads to this storage, ignore the backup and upload again.',
        detail: raw,
        ignoreBackup: { batchId: err.batchId, index: err.remoteIndex },
      };
    }

    if (lower.includes('issuer-state') || lower.includes('soc issuer-state')) {
      return {
        message: 'Issuer-state backup to Swarm failed',
        warning:
          'Your file is already on the network; only the encrypted stamper-state snapshot (used to recover this storage in another browser) could not be written. You can keep uploading. If this repeats, use a larger storage, or reset the local state of this storage (Settings → Advanced mode, then the storage list).',
        detail: raw,
      };
    }

    if (lower.includes('bucket is full')) {
      return {
        message: 'One chunk of this file belongs to a full bucket',
        warning:
          'Swarm splits a storage into 65,536 buckets. Each bucket holds a fixed number of chunks. One chunk of this file belongs to a bucket that is full, so the upload stopped. Other files can still work, and chunks already sent stay stored. Use a larger storage for this file. A top-up does not help: it adds time, not space. To check the counters, turn on Advanced mode in Settings and look at the storage list.',
        detail: raw,
        keepUploadFormOpen: true,
      };
    }

    // Fresh self-custody batches: Bee often says `invalid batch id` while the
    // gateway batchstore is still indexing createBatch — same transient as
    // StampNotReadyError (classifier normally catches this before we get here).
    if (lower.includes('invalid batch')) {
      return {
        message: 'Storage not ready yet',
        warning:
          'The Bee gateway has not indexed this batch yet. Wait a few seconds and click Upload again — your file selection is preserved.',
        detail: raw,
        transient: true,
      };
    }
    if (lower.includes('batch') && (lower.includes('not found') || lower.includes('unknown'))) {
      return {
        message:
          "Bee doesn't recognize this batch — check gateway postage contract config",
        detail:
          "Almost certainly the gateway watches a different postage-stamp contract than the one that created this batch. Compare Bee's `--postage-stamp-contract-address` with the app's GNOSIS stamp address.",
      };
    }
    if (lower.includes('insufficient') && lower.includes('stamp')) {
      return {
        message:
          'Bee says this stamp is not valid for this chunk — check hot-key ownership',
        detail: raw,
      };
    }
    if (lower.includes('signer') || lower.includes('signature')) {
      return { message: 'Bee rejected the stamp signature', detail: raw };
    }
    if (lower.includes('bucket')) {
      return {
        message: 'Bee rejected a stamp / bucket allocation',
        detail: raw,
      };
    }
    return { message: 'Upload failed', detail: raw };
  };

  /**
   * Multi-file self-custody upload (Pattern: "N files, N references"). Each
   * file becomes its own minimal Mantaray manifest with a single fork; the
   * Stamper instance is shared across files so bucket counters advance
   * monotonically (matches what 1.1.x's session-token multi-file upload did,
   * but without any server-side stamping).
   */
  const handleSelfCustodyMultiUpload = async (files: File[]) => {
    if (!postageBatchId || !walletClient || !publicClient || !address) return;
    setIsLoading(true);
    setShowOverlay(true);
    setUploadStep('uploading');
    setChunkUploadTransport(null);
    setLiveStreamSocketCount(0);
    setIsNewStampCreated(false);
    setUploadProgress(0);
    setMultiFileResults([]);
    setStatusMessage({ step: 'Uploading', message: 'Preparing multi-file upload…' });

    try {
      const batchIdHex = postageBatchId.startsWith('0x')
        ? (postageBatchId as `0x${string}`)
        : (`0x${postageBatchId}` as `0x${string}`);
      const depthForUpload = await resolveUploadDepth(batchIdHex);
      const derived = await ensureHotKey();

      setStatusMessage({
        step: 'Uploading',
        message: `Chunking and stamping ${files.length} files locally — nothing leaves your browser.`,
      });
      setIsDistributing(false);

      setStateBackupFailed(false);
      const result = await uploadMultipleFilesClientSide({
        files,
        batchId: batchIdHex,
        hotKey: derived,
        depth: depthForUpload,
        beeApiUrl,
        onProgress: (fileIndex, totalFiles, fileProgress) => {
          // Composite progress: per-file [0..1] mapped into the full [0..99]
          // band, weighted equally per file. Doesn't account for filesize
          // variance but matches what users expect from "N of M files".
          const perFileWeight = 1 / Math.max(1, totalFiles);
          const within = Math.min(
            1,
            fileProgress.processed / Math.max(1, fileProgress.total)
          );
          const overall = (fileIndex * perFileWeight + within * perFileWeight) * 100;
          setUploadProgress(Math.min(99, overall));
          if (overall >= 99) setIsDistributing(true);
        },
        onStatus: msg => setStatusMessage({ step: 'Uploading', message: msg }),
        onUploadTransport: handleUploadTransport,
        redundancyLevel,
      });
      if (!result.issuerStateSoc) setStateBackupFailed(true);

      setMultiFileResults(result.results);
      setUploadProgress(100);
      console.log('[ClientSideUpload] chunk transport:', result.uploadTransport ?? 'http');

      // Persist successes to upload history with their own references.
      try {
        const stampStatus = await fetchStampInfo(batchIdHex, beeApiUrl);
        const expiryDate = firstGuessExpiry(stampStatus);
        for (const r of result.results) {
          if (r.success && r.reference) {
            const refHex = r.reference.startsWith('0x') ? r.reference.slice(2) : r.reference;
            const file = files.find(f => manifestPathForFilename(f.name) === r.filename);
            saveUploadReference(
              refHex,
              postageBatchId,
              expiryDate,
              r.filename,
              false,
              file?.size,
              false,
              redundancyLevel
            );
          }
        }
      } catch (err) {
        console.warn('Failed to fetch stamp info post multi-file upload:', err);
      }

      const successCount = result.results.filter(r => r.success).length;
      setStatusMessage({
        step: 'Complete',
        message: `Upload complete: ${successCount}/${files.length} files uploaded`,
        isSuccess: true,
      });
      setUploadStep('complete');
      setSelectedDays(null);
      setIsDistributing(false);
      setIsLoading(false);
      setTimeout(() => {
        setUploadStep('idle');
        setShowOverlay(false);
        setIsLoading(false);
        setUploadProgress(0);
      }, 900000);
    } catch (err) {
      console.error('Multi-file self-custody upload failed:', err);
      const translated = translateSelfCustodyUploadError(err);
      setStatusMessage({
        step: 'Error',
        message:
          err instanceof StampNotReadyError ? 'Storage not ready yet' : translated.message,
        error:
          err instanceof StampNotReadyError ? translated.message : translated.detail,
        warning: translated.warning,
        ignoreBackup: translated.ignoreBackup,
        isError: true,
      });
      setUploadStep('ready');
      setUploadProgress(0);
      setIsDistributing(false);
      setIsLoading(false);
    }
  };

  /**
   * Folder / website / archive self-custody upload (Pattern: "N files, ONE
   * reference"). A single Mantaray manifest is built with one fork per
   * `entry.path`, optionally setting `website-index-document` and
   * `website-error-document`. Inputs accepted:
   *
   *   • a `webkitdirectory` file selection (recursive folder picker)
   *   • a single `.zip`/`.tar`/`.tgz`/`.tar.gz` archive (extracted client-side)
   *
   * In both cases, if no root `index.html` is present the helper auto-injects
   * a Swarm-styled directory listing matching the legacy 1.1.x behaviour.
   */
  const handleSelfCustodyCollectionUpload = async (
    entries: Array<{ path: string; data: File | Uint8Array; contentType?: string }>,
    folderName: string
  ) => {
    if (!postageBatchId || !walletClient || !publicClient || !address) return;
    setIsLoading(true);
    setShowOverlay(true);
    setUploadStep('uploading');
    setChunkUploadTransport(null);
    setLiveStreamSocketCount(0);
    setIsNewStampCreated(false);
    setUploadProgress(0);
    setStatusMessage({ step: 'Uploading', message: 'Preparing collection upload…' });

    try {
      const batchIdHex = postageBatchId.startsWith('0x')
        ? (postageBatchId as `0x${string}`)
        : (`0x${postageBatchId}` as `0x${string}`);
      const depthForUpload = await resolveUploadDepth(batchIdHex);
      const derived = await ensureHotKey();

      // Inject a generated index.html if the user hasn't supplied one. The
      // listing is the same Swarm-styled page the legacy folder upload
      // produced — see `FolderArchiveExtract.buildSwarmIndexHtml`.
      const paths = entries.map(e => e.path);
      const finalEntries = [...entries];
      const rootIndex = findRootIndexDocument(paths);
      if (!rootIndex) {
        const indexHtml = buildSwarmIndexHtml({ folderName, paths });
        finalEntries.unshift({
          path: 'index.html',
          data: new TextEncoder().encode(indexHtml),
          contentType: 'text/html; charset=utf-8',
        });
      }

      setStatusMessage({
        step: 'Uploading',
        message: `Chunking and stamping ${finalEntries.length} files locally — nothing leaves your browser.`,
      });
      setIsDistributing(false);

      setStateBackupFailed(false);
      const result = await uploadFilesAsCollectionClientSide({
        entries: finalEntries,
        batchId: batchIdHex,
        hotKey: derived,
        depth: depthForUpload,
        beeApiUrl,
        website: { indexDocument: rootIndex ?? 'index.html', errorDocument: 'error.html' },
        onProgress: (processed, total) => {
          const pct = Math.min(99, Math.round((processed / Math.max(total, 1)) * 100));
          setUploadProgress(pct);
          if (pct >= 99) setIsDistributing(true);
        },
        onStatus: msg => setStatusMessage({ step: 'Uploading', message: msg }),
        onUploadTransport: handleUploadTransport,
        redundancyLevel,
      });
      if (!result.issuerStateSoc) setStateBackupFailed(true);

      setUploadProgress(100);
      const refHex = result.reference.startsWith('0x')
        ? result.reference.slice(2)
        : result.reference;
      console.log('[ClientSideUpload] chunk transport:', result.uploadTransport ?? 'http');

      // The upload succeeded, so the history record must not depend on the
      // gateway answering `/batches` (slow, not proxied, or not indexed yet).
      // The expiry here is only a first guess: the Files tab reads the real
      // one from the chain when it opens.
      const stampStatus = await fetchStampInfo(batchIdHex, beeApiUrl);
      try {
        const totalBytes = entries.reduce(
          (s, e) => s + (e.data instanceof File ? e.data.size : e.data.length),
          0
        );
        const expiryDate = firstGuessExpiry(stampStatus);
        saveUploadReference(
          refHex,
          postageBatchId,
          expiryDate,
          folderName,
          true, // isWebpageUpload — folder/website uploads serve via index.html
          totalBytes,
          true, // isFolderUpload — flagged so the history UI shows the folder icon
          redundancyLevel
        );
      } catch (err) {
        console.warn('Failed to save folder upload to history:', err);
      }
      if (stampStatus) {
        const totalSizeString =
          STORAGE_OPTIONS.find(o => o.depth === stampStatus.depth)?.size ??
          `depth ${stampStatus.depth}`;
        const realUtilizationPercent = stampUtilizationPercent(stampStatus);
        setUploadStampInfo({
          ...stampStatus,
          totalSize: totalSizeString,
          usedSize: `${realUtilizationPercent.toFixed(1)}%`,
          remainingSize: `${(100 - realUtilizationPercent).toFixed(1)}%`,
          utilizationPercent: realUtilizationPercent,
          createdDate: formatDateEU(new Date()),
        });
      }

      setStatusMessage({
        step: 'Complete',
        message: `Upload Successful. Reference: ${refHex.slice(0, 6)}...${refHex.slice(-4)}`,
        isSuccess: true,
        reference: refHex,
        // No filename: link to the root `/bzz/<ref>/`, which serves the index
        // document. This is the link to share, and the Files tab uses it too.
      });
      setUploadStep('complete');
      setSelectedDays(null);
      setIsDistributing(false);
      setIsLoading(false);
      setTimeout(() => {
        setUploadStep('idle');
        setShowOverlay(false);
        setIsLoading(false);
        setUploadProgress(0);
      }, 900000);
    } catch (err) {
      console.error('Folder/collection self-custody upload failed:', err);
      const translated = translateSelfCustodyUploadError(err);
      setStatusMessage({
        step: 'Error',
        message:
          err instanceof StampNotReadyError ? 'Storage not ready yet' : translated.message,
        error:
          err instanceof StampNotReadyError ? translated.message : translated.detail,
        warning: translated.warning,
        ignoreBackup: translated.ignoreBackup,
        isError: true,
      });
      setUploadStep('ready');
      setUploadProgress(0);
      setIsDistributing(false);
      setIsLoading(false);
    }
  };

  /**
   * NFT collection self-custody upload (Pattern: ZIP → 2 references).
   * Calls into {@link processNFTCollectionClientSide} which extracts the
   * ZIP locally, uploads the `images/` folder as one Mantaray collection,
   * rewrites the metadata JSON to point at `bzz.link/bzz/<imagesRef>/<file>`,
   * and uploads the resulting metadata folder as a second Mantaray
   * collection. Returns both root references for the success panel.
   */
  const handleSelfCustodyNFTUpload = async (zipFile: File) => {
    if (!postageBatchId || !walletClient || !publicClient || !address) return;
    setIsLoading(true);
    setShowOverlay(true);
    setUploadStep('uploading');
    setChunkUploadTransport(null);
    setLiveStreamSocketCount(0);
    setIsNewStampCreated(false);
    setUploadProgress(0);
    setNftCollectionResult(null);
    setStatusMessage({ step: 'Uploading', message: 'Preparing NFT collection upload…' });

    try {
      const batchIdHex = postageBatchId.startsWith('0x')
        ? (postageBatchId as `0x${string}`)
        : (`0x${postageBatchId}` as `0x${string}`);
      const depthForUpload = await resolveUploadDepth(batchIdHex);
      const derived = await ensureHotKey();

      setStatusMessage({
        step: 'Uploading',
        message: 'Extracting ZIP and stamping locally — nothing leaves your browser.',
      });
      setIsDistributing(false);

      const result = await processNFTCollectionClientSide({
        zipFile,
        batchId: batchIdHex,
        hotKey: derived,
        depth: depthForUpload,
        beeApiUrl,
        onProgress: (percent, _stage) => {
          setUploadProgress(Math.min(99, percent));
          if (percent >= 99) setIsDistributing(true);
        },
        onStatus: msg => setStatusMessage({ step: 'Uploading', message: msg }),
        onUploadTransport: handleUploadTransport,
        redundancyLevel,
      });

      setNftCollectionResult(result);
      setUploadProgress(100);

      // Save BOTH references to the upload history so users can re-find
      // them later. Mark them as folder uploads so the history UI can
      // render the folder icon.
      try {
        const stampStatus = await fetchStampInfo(batchIdHex, beeApiUrl);
        const expiryDate = firstGuessExpiry(stampStatus);
        const imagesRefHex = result.imagesReference.startsWith('0x')
          ? result.imagesReference.slice(2)
          : result.imagesReference;
        const metadataRefHex = result.metadataReference.startsWith('0x')
          ? result.metadataReference.slice(2)
          : result.metadataReference;
        saveUploadReference(
          imagesRefHex,
          postageBatchId,
          expiryDate,
          `${zipFile.name} — images`,
          false,
          zipFile.size,
          true,
          redundancyLevel
        );
        saveUploadReference(
          metadataRefHex,
          postageBatchId,
          expiryDate,
          `${zipFile.name} — metadata`,
          false,
          undefined,
          true,
          redundancyLevel
        );
      } catch (err) {
        console.warn('Failed to record NFT references in upload history:', err);
      }

      setStatusMessage({
        step: 'Complete',
        message: `NFT collection uploaded: ${result.totalImages} images, ${result.totalMetadata} metadata files`,
        isSuccess: true,
      });
      setUploadStep('complete');
      setSelectedDays(null);
      setIsDistributing(false);
      setIsLoading(false);
      setTimeout(() => {
        setUploadStep('idle');
        setShowOverlay(false);
        setIsLoading(false);
        setUploadProgress(0);
      }, 900000);
    } catch (err) {
      console.error('NFT collection self-custody upload failed:', err);
      const translated = translateSelfCustodyUploadError(err);
      setStatusMessage({
        step: 'Error',
        message:
          err instanceof StampNotReadyError ? 'Storage not ready yet' : translated.message,
        error:
          err instanceof StampNotReadyError ? translated.message : translated.detail,
        warning: translated.warning,
        ignoreBackup: translated.ignoreBackup,
        isError: true,
      });
      setUploadStep('ready');
      setUploadProgress(0);
      setIsDistributing(false);
      setIsLoading(false);
    }
  };

  /**
   * Dispatch the right self-custody upload helper based on the UI toggles.
   * Order matters: NFT-collection wins over generic archive handling, and
   * folder upload wins over single-file when both are somehow set. The
   * checkbox handlers below already prevent overlapping modes; this is just
   * a defensive ordering for the dispatch.
   */
  const handleFileUpload = async () => {
    if (!postageBatchId || !walletClient || !publicClient) {
      console.error('Missing postage batch ID or wallet', {
        postageBatchId,
        walletClient,
        publicClient,
      });
      return;
    }

    // NFT collection: a single ZIP with `images/` and `json/` folders.
    if (isNFTCollection && selectedFile && selectedFile.name.toLowerCase().endsWith('.zip')) {
      return handleSelfCustodyNFTUpload(selectedFile);
    }

    // Folder picker (webkitdirectory): a FileList already representing the tree.
    if (isFolderUpload && selectedFiles.length > 0) {
      const firstRel = (selectedFiles[0] as File & { webkitRelativePath?: string })
        .webkitRelativePath;
      const folderName = firstRel ? firstRel.split('/')[0] : 'folder';
      const entries = selectedFiles
        .map(f => {
          const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath;
          // Strip the leading "<folderName>/" so paths inside the manifest
          // are relative to the folder root, not absolute. Matches what the
          // legacy folder upload produced.
          // Plain prefix check: a folder name can contain regex characters.
          const prefix = `${folderName}/`;
          const path = rel ? (rel.startsWith(prefix) ? rel.slice(prefix.length) : rel) : f.name;
          return { path, data: f as File };
        })
        .filter(e => e.path && !e.path.endsWith('/'));
      return handleSelfCustodyCollectionUpload(entries, folderName);
    }

    // Single archive (.zip / .tar / .tar.gz / .tgz) with `serveUncompressed` on:
    // extract client-side and upload as a collection.
    if (selectedFile && serveUncompressed && isExtractableArchive(selectedFile.name)) {
      try {
        setStatusMessage({
          step: 'Uploading',
          message: `Extracting ${selectedFile.name}…`,
        });
        const archiveEntries = await extractArchiveToEntries(selectedFile);
        if (archiveEntries.length === 0) {
          throw new Error('Archive contained no uploadable files');
        }
        const folderName = selectedFile.name.replace(/\.(zip|tar|tar\.gz|tgz|gz)$/i, '');
        // A ZIP of a folder keeps the folder as the top level. Serve its
        // contents at the root, as the folder picker does.
        return handleSelfCustodyCollectionUpload(
          stripSingleRootFolder(archiveEntries).map(e => ({ path: e.path, data: e.data })),
          folderName
        );
      } catch (err) {
        console.error('Archive extraction failed:', err);
        setStatusMessage({
          step: 'Error',
          message: 'Failed to extract archive',
          error: err instanceof Error ? err.message : String(err),
          isError: true,
        });
        return;
      }
    }

    // Multi-file mode: each file gets its own reference.
    if (isMultipleFiles && selectedFiles.length > 0) {
      return handleSelfCustodyMultiUpload(selectedFiles);
    }

    // Default: single file (which keeps the original isWebsite=false manifest
    // shape — the user's file becomes the index document of a 1-fork tree).
    if (selectedFile) {
      return handleSelfCustodyUpload(selectedFile);
    }

    console.error('No file selection matched any upload mode', {
      selectedFile,
      selectedFiles,
      isMultipleFiles,
      isFolderUpload,
      isNFTCollection,
    });
  };

  const handleOpenDropdown = (dropdownName: string) => {
    setActiveDropdown(dropdownName);
  };

  const handleTokenSelect = (address: string, token: any) => {
    console.log('Token manually selected:', address, token?.symbol);

    // Only reset duration if this is a user-initiated token change (not during initial loading)
    if (fromToken && address !== fromToken) {
      console.log('Resetting duration due to token change');
      setSelectedDays(null);
      setTotalUsdAmount(null);
      setInsufficientFunds(false);
      setLiquidityError(false);
      setAggregatorDown(false);
      setIsPriceEstimating(false);
    }

    setFromToken(address);
    setSelectedTokenInfo(token);
  };

  // Reset insufficientFunds whenever the selected token changes
  useEffect(() => {
    // When token info changes, reset insufficient funds flag
    if (selectedTokenInfo) {
      setInsufficientFunds(false);
    }
  }, [selectedTokenInfo]);

  // Also reset insufficientFunds when the selectedChainId or selectedDays changes
  useEffect(() => {
    setInsufficientFunds(false);
  }, [selectedChainId, selectedDays]);

  // Add a new state variable to the component
  const [uploadStampInfo, setUploadStampInfo] = useState<StampInfo | null>(null);

  const dismissStatusOverlay = useCallback(() => {
    setShowOverlay(false);
    setStatusMessage({ step: '', message: '' });
    setUploadStep('idle');
    setIsLoading(false);
    setExecutionResult(null);
    setSelectedFile(null);
    setSelectedFiles([]);
    setMultiFileResults([]);
    setNftCollectionResult(null);
    setIsDistributing(false);
    setIsNewStampCreated(false);
    setUploadStampInfo(null);
    setUploadProgress(0);
    setChunkUploadTransport(null);
    setTopUpCompleted(false);
    setTopUpInfo(null);
  }, []);

  // A failed or cancelled purchase leaves `uploadStep` at 'idle'. Its message
  // stays on screen until the user closes it.
  const isPurchaseNotice = !!statusMessage.isError || statusMessage.step === 'Cancelled';

  // originalStampInfo state declaration moved to the top with other state declarations

  // This useEffect will be moved after fetchStampInfo declaration

  // Modified URL parameter parsing to also check for hash fragments
  useEffect(() => {
    // Only run on client-side
    if (typeof window !== 'undefined') {
      // First check query parameters
      const url = new URL(window.location.href);
      const stampParam = url.searchParams.get('topup');

      // Then check hash fragments (e.g., #topup=batchId)
      const hash = window.location.hash;
      const hashMatch = hash.match(/^#topup=([a-fA-F0-9]+)$/);

      if (stampParam) {
        // Format with 0x prefix for contract call
        const formattedBatchId = stampParam.startsWith('0x') ? stampParam : `0x${stampParam}`;
        console.log(`Found stamp ID in URL query: ${formattedBatchId}`);
        setTopUpBatchId(formattedBatchId);
        setIsTopUp(true);
      } else if (hashMatch && hashMatch[1]) {
        // Format with 0x prefix for contract call
        const hashBatchId = hashMatch[1];
        const formattedBatchId = hashBatchId.startsWith('0x') ? hashBatchId : `0x${hashBatchId}`;
        console.log(`Found stamp ID in URL hash: ${formattedBatchId}`);
        setTopUpBatchId(formattedBatchId);
        setIsTopUp(true);
      }
    }
  }, []); // Only run once on mount

  // Function to fetch stamp information for a given batchId
  const fetchStampInfoForComponent = useCallback(
    async (batchId: string): Promise<StampInfo | null> => {
      return await fetchStampInfo(batchId, beeApiUrl);
    },
    [beeApiUrl]
  );

  // Add this effect to fetch stamp info when topUpBatchId is set
  useEffect(() => {
    // Only fetch if we have a topUpBatchId and we're in top-up mode
    if (topUpBatchId && isTopUp) {
      let cancelled = false;
      const getStampInfo = async () => {
        // The batch details unlock the payment button, so load them only for a
        // batch that the registry can top up.
        setTopUpEligibility(null);
        setOriginalStampInfo(null);
        const eligibility = await readTopUpEligibility(topUpBatchId);
        if (cancelled) return;
        setTopUpEligibility(eligibility);
        if (eligibility !== 'registered') return;

        let stampInfo = await fetchStampInfoForComponent(topUpBatchId);
        if (!stampInfo) {
          // Gateway down / not indexed yet: fall back to the Postage Stamp
          // contract so a top-up never silently degrades into a new-batch buy.
          try {
            const onChain = await fetchBatchFromContract(
              getGnosisPublicClient().client as any,
              topUpBatchId
            );
            if (onChain.exists) {
              stampInfo = {
                batchID: onChain.batchId.slice(2),
                utilization: 0,
                usable: true,
                depth: onChain.depth,
                amount: onChain.normalisedBalance.toString(),
                bucketDepth: onChain.bucketDepth,
                exists: true,
                batchTTL: 0,
              };
            }
          } catch (err) {
            console.warn('On-chain lookup for top-up batch failed:', err);
          }
        }
        if (cancelled) return;
        if (stampInfo) {
          console.log('Fetched original stamp info:', stampInfo);
          setOriginalStampInfo(stampInfo);

          // Update the depth to match the original stamp
          setSelectedDepth(stampInfo.depth);

          // Lock the depth to the original value since we can't change it for top-ups
          setSwarmConfig(prev => ({
            ...prev,
            swarmBatchDepth: stampInfo.depth.toString(),
          }));
        }
      };

      getStampInfo();
      return () => {
        cancelled = true;
      };
    }
  }, [topUpBatchId, isTopUp, fetchStampInfoForComponent, topUpCheckAttempt]);

  // Calculate amount for topping up an existing batch
  const calculateTopUpAmount = (originalDepth: number) => {
    if (currentPrice === null || !selectedDays) return 0n;

    // We use the original depth from the stamp, not the currently selected depth
    const initialPaymentPerChunkPerDay = BigInt(currentPrice) * BigInt(validityBlocksPerDay);
    const totalPricePerDuration = initialPaymentPerChunkPerDay * BigInt(selectedDays);

    // Calculate for the original batch depth
    return totalPricePerDuration * BigInt(2 ** originalDepth);
  };

  // Set hasMounted and badge label by host: LOCAL (localhost), TEST (beeport.xyz), BETA (elsewhere)
  useEffect(() => {
    setHasMounted(true);
    if (typeof window === 'undefined') return;
    const host = window.location.hostname;
    if (host === 'localhost' || host === '127.0.0.1') setBadgeLabel('LOCAL');
    else if (host === 'beeport.xyz') setBadgeLabel('TEST');
    else setBadgeLabel('BETA');
  }, []);

  return (
    <div className={styles.container}>
      <div className={styles.betaBadge}>{badgeLabel}</div>
      <div className={styles.tabContainer}>
        <button
          className={`${styles.tabButton} ${
            !showHelp && !showStampList && !showUploadHistory ? styles.activeTab : ''
          }`}
          onClick={() => {
            setShowHelp(false);
            setShowStampList(false);
            setShowUploadHistory(false);
          }}
        >
          {isTopUp ? 'Top Up' : 'Buy'}
        </button>
        <button
          className={`${styles.tabButton} ${showStampList ? styles.activeTab : ''}`}
          onClick={() => {
            setShowHelp(false);
            setShowStampList(true);
            setShowUploadHistory(false);
          }}
        >
          Upload
        </button>
        <button
          className={`${styles.tabButton} ${showUploadHistory ? styles.activeTab : ''}`}
          onClick={() => {
            setShowHelp(false);
            setShowStampList(false);
            setShowUploadHistory(true);
          }}
        >
          Files
        </button>
        <button
          className={`${styles.tabButton} ${showHelp ? styles.activeTab : ''}`}
          onClick={() => {
            setShowHelp(true);
            setShowStampList(false);
            setShowUploadHistory(false);
          }}
          aria-label="Settings"
        >
          <svg
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <circle cx="12" cy="12" r="3"></circle>
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
          </svg>
        </button>
      </div>

      {!showHelp &&
      !showStampList &&
      !showUploadHistory &&
      topUpBatchId &&
      topUpEligibility &&
      topUpEligibility !== 'registered' ? (
        <TopUpBlockedNotice
          batchId={topUpBatchId}
          reason={topUpEligibility}
          onRetry={() => setTopUpCheckAttempt(n => n + 1)}
        />
      ) : !showHelp && !showStampList && !showUploadHistory ? (
        <>
          {/* ── Self-custody info panel (always-on; SWIP §Client-side stamping mode α) */}
          {!hotKey && !cachedHotKeyAddress && (
            <div className={styles.inputGroup}>
              <div className={styles.priceInfo}>
                <div>
                  🔑 Your wallet will be asked to sign a single message to derive a storage key.
                  The key never leaves this tab.
                </div>
              </div>
            </div>
          )}

          <div className={styles.inputGroup}>
            <label className={styles.label} data-tooltip="Select chain with funds">
              From chain
            </label>
            <SearchableChainDropdown
              selectedChainId={selectedChainId || ChainId.DAI}
              availableChains={availableChains}
              onChainSelect={chainId => {
                setSelectedChainId(chainId);
                switchChain?.({ chainId });
              }}
              isChainsLoading={isChainsLoading}
              isLoading={isChainsLoading}
              activeDropdown={activeDropdown}
              onOpenDropdown={handleOpenDropdown}
              sortMethod="priority"
            />
          </div>

          <div className={styles.inputGroup}>
            <label className={styles.label} data-tooltip="Select token you want to spend">
              From token
            </label>
            <SearchableTokenDropdown
              fromToken={fromToken}
              selectedChainId={selectedChainId || ChainId.DAI}
              isWalletLoading={isWalletLoading}
              isTokensLoading={isTokensLoading}
              isConnected={isConnected}
              tokenBalances={tokenBalances}
              selectedTokenInfo={selectedTokenInfo}
              availableTokens={availableTokens}
              onTokenSelect={handleTokenSelect}
              minBalanceUsd={MIN_TOKEN_BALANCE_USD}
              activeDropdown={activeDropdown}
              onOpenDropdown={handleOpenDropdown}
            />
          </div>

          {!isTopUp && (
            <div className={styles.inputGroup}>
              <label
                className={styles.label}
                data-tooltip="Storage is paid for with postage stamps. It is used to pay to store and host data in Swarm"
              >
                Storage
              </label>
              <StorageStampsDropdown
                storageOptions={STORAGE_OPTIONS}
                selectedDepth={selectedDepth}
                onDepthChange={handleDepthChange}
                disabled={isLoading}
              />
            </div>
          )}

          <div className={styles.inputGroup}>
            <label
              className={styles.label}
              data-tooltip="Approximate storage duration - actual duration varies with BZZ price oracle changes"
            >
              {isTopUp ? 'Additional duration' : 'Storage duration'} (approx.)
            </label>
            <StorageDurationDropdown
              timeOptions={TIME_OPTIONS}
              selectedDays={selectedDays}
              onDaysChange={setSelectedDays}
              disabled={isLoading}
              placeholder={isTopUp ? 'Please select additional duration' : 'Please select duration'}
            />
          </div>

          {selectedDays && totalUsdAmount !== null && Number(totalUsdAmount) !== 0 && (
            <p className={styles.priceInfo}>
              {aggregatorDown
                ? 'LIFI Router Error: Please try later'
                : liquidityError
                  ? 'Not enough liquidity for this swap'
                  : insufficientFunds
                    ? `Cost ($${Number(totalUsdAmount).toFixed(2)}) exceeds your balance`
                    : `Cost without gas ~ $${Number(totalUsdAmount).toFixed(2)}`}
            </p>
          )}

          {selectedDays && priceUnavailable && (
            <p className={styles.priceInfo} role="status">
              {priceUnavailable} The price loads again automatically.
            </p>
          )}

          <div className={styles.buttonContainer}>
            <button
              className={`${styles.button} ${
                !isConnected
                  ? ''
                  : !selectedDays ||
                      !fromToken ||
                      liquidityError ||
                      aggregatorDown ||
                      priceUnavailable ||
                      insufficientFunds
                    ? styles.buttonDisabled
                    : ''
              } ${isPriceEstimating ? styles.calculatingButton : ''}`}
              disabled={
                isConnected &&
                (!selectedDays ||
                  !fromToken ||
                  liquidityError ||
                  aggregatorDown ||
                  !!priceUnavailable ||
                  insufficientFunds ||
                  isPriceEstimating ||
                  (isTopUp && !originalStampInfo))
              }
              onClick={!hasMounted || !isConnected ? handleGetStarted : handleSwap}
            >
              {isLoading ? (
                <div>Loading...</div>
              ) : !hasMounted || !isConnected ? (
                'Get Started'
              ) : !selectedDays ? (
                'Choose Timespan'
              ) : !fromToken ? (
                'No Token Available'
              ) : isPriceEstimating ? (
                'Calculating Cost...'
              ) : priceUnavailable ? (
                'Price not available'
              ) : aggregatorDown ? (
                'LIFI Router Error: Please try later'
              ) : liquidityError ? (
                "Cannot Swap - Can't Find Route"
              ) : insufficientFunds ? (
                'Insufficient Balance'
              ) : isTopUp && !originalStampInfo ? (
                'Loading Batch…'
              ) : isTopUp ? (
                'Top Up Batch'
              ) : (
                'Buy Storage'
              )}
            </button>

            {/* Approval dropdown — kept so the user can pre-pick exact vs infinite
                approve mode for the BZZ allowance the buy flow will request. */}
            {false && showApprovalDropdown && (
                <div className={styles.approvalOptionsOutside} ref={approvalDropdownRef}>
                  <button
                    className={`${styles.approvalOption} ${approvalType === 'exact' ? styles.approvalOptionActive : ''}`}
                    onClick={e => {
                      e.stopPropagation();
                      setApprovalType('exact');
                      setShowApprovalDropdown(false);
                    }}
                  >
                    <span>Approve</span>
                    <span className={styles.approvalDescription}>Exact amount needed</span>
                  </button>
                  <button
                    className={`${styles.approvalOption} ${approvalType === 'infinite' ? styles.approvalOptionActive : ''}`}
                    onClick={e => {
                      e.stopPropagation();
                      setApprovalType('infinite');
                      setShowApprovalDropdown(false);
                    }}
                  >
                    <span>Approve Infinite</span>
                    <span className={styles.approvalDescription}>No future approvals needed</span>
                  </button>
                </div>
              )}
          </div>

          {executionResult && (
            <pre className={styles.resultBox}>{JSON.stringify(executionResult, null, 2)}</pre>
          )}

        </>
      ) : showHelp ? (
        <HelpSection
          beeApiUrl={beeApiUrl}
          setBeeApiUrl={setBeeApiUrl}
          isCustomNode={isCustomNode}
          setIsCustomNode={setIsCustomNode}
          isCustomRpc={isCustomRpc}
          setIsCustomRpc={setIsCustomRpc}
          customRpcUrl={customRpcUrl}
          setCustomRpcUrl={setCustomRpcUrl}
          useCustomSlippage={useCustomSlippage}
          setUseCustomSlippage={setUseCustomSlippage}
          customSlippagePercent={customSlippagePercent}
          setCustomSlippagePercent={setCustomSlippagePercent}
          showAdvancedInfo={showAdvancedInfo}
          setShowAdvancedInfo={setShowAdvancedInfo}
          walletAddress={address}
          hotKeyAddress={hotKey?.address ?? cachedHotKeyAddress ?? undefined}
        />
      ) : showStampList ? (
        <StampListSection
          showAdvancedInfo={showAdvancedInfo}
          setShowStampList={setShowStampList}
          address={address}
          beeApiUrl={beeApiUrl}
          setPostageBatchId={setPostageBatchId}
          setShowOverlay={setShowOverlay}
          setUploadStep={setUploadStep}
          setSelectedDepth={setSelectedDepth}
          clearParentUploadError={() => setStatusMessage({ step: '', message: '' })}
        />
      ) : showUploadHistory ? (
        <UploadHistorySection address={address} setShowUploadHistory={setShowUploadHistory} />
      ) : null}
      {/* Overlay must stay mounted across tab switches — otherwise switching
          Upload / History / Help during a long upload unmounted the UI while
          chunk POSTs continued in the background. */}
      {(isLoading || (showOverlay && (uploadStep !== 'idle' || isPurchaseNotice))) && (
        <div
          className={styles.overlay}
          onClick={() => {
            // During file pick / upload, only the × button dismisses — clicking the
            // dimmed backdrop (e.g. to close the erasure-coding menu) must not
            // dump the user back to the home screen.
            if (uploadStep === 'ready' || uploadStep === 'uploading') return;
            // The click that brings the page back from a wallet window must not
            // close an error before the user reads it.
            if (isPurchaseNotice) return;
            dismissStatusOverlay();
          }}
        >
          <div
            className={`${styles.statusBox} ${statusMessage.isSuccess ? styles.success : ''}`}
            onClick={e => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
          >
            {/* Always show close button */}
            <button type="button" className={styles.closeButton} onClick={dismissStatusOverlay}>
              ×
            </button>

            {!['ready', 'uploading'].includes(uploadStep) && (
              <>
                {isLoading && statusMessage.step !== 'Complete' && (
                  <div className={styles.spinner}></div>
                )}
                <div className={styles.statusMessage}>
                  <h3 className={statusMessage.isSuccess ? styles.success : ''}>
                    {statusMessage.message}
                  </h3>
                  {statusMessage.error && (
                    <div className={styles.errorMessage}>{statusMessage.error}</div>
                  )}
                  {statusMessage.warning && (
                    <div className={styles.warningMessage}>{statusMessage.warning}</div>
                  )}

                  {remainingTime !== null &&
                    estimatedTime !== null &&
                    (statusMessage.step === 'Route' ||
                      statusMessage.step === 'deposit' ||
                      statusMessage.step === 'Quoting' ||
                      statusMessage.step === 'Relay') && (
                      <div className={styles.bridgeTimer}>
                        <p>Estimated time remaining: {formatTime(remainingTime)}</p>
                        <div className={styles.progressBarContainer}>
                          <div
                            className={styles.progressBar}
                            style={{
                              width: `${Math.max(
                                0,
                                Math.min(100, (1 - remainingTime / estimatedTime) * 100)
                              )}%`,
                            }}
                          />
                        </div>
                      </div>
                    )}
                </div>
              </>
            )}

            {['ready', 'uploading'].includes(uploadStep) && (
              <div className={styles.uploadBox}>
                <div className={styles.uploadTitleRow}>
                  <h3 className={styles.uploadTitle}>
                    {postageBatchId
                      ? `Upload to ${
                          postageBatchId.startsWith('0x')
                            ? postageBatchId.slice(2, 8)
                            : postageBatchId.slice(0, 6)
                        }...${postageBatchId.slice(-4)}`
                      : 'Upload File'}
                  </h3>
                  {(beeNodeHealth.state.version ||
                    uploadStep === 'uploading') && (
                    <div className={styles.uploadMetaBadges}>
                      {beeNodeHealth.state.status === 'ok' &&
                        beeNodeHealth.state.version && (
                          <span
                            className={`${styles.uploadMetaBadge} ${styles.gatewayVersionBadge} ${
                              beeSupportsChunkStream(beeNodeHealth.state.version)
                                ? ''
                                : styles.gatewayVersionLegacy
                            }`}
                            title={
                              beeSupportsChunkStream(beeNodeHealth.state.version)
                                ? 'Gateway supports Bee 2.8.1+ features (WebSocket chunk stream, /batches API).'
                                : 'Upgrade the Bee gateway to 2.8.1+ for WebSocket uploads and newer API endpoints.'
                            }
                          >
                            via Bee {beeNodeHealth.state.version}
                            {beeSupportsChunkStream(beeNodeHealth.state.version)
                              ? ' ✓'
                              : ' — upgrade'}
                          </span>
                        )}
                      {uploadStep === 'uploading' &&
                        (chunkUploadTransport ? (
                          <span
                            className={`${styles.uploadMetaBadge} ${
                              chunkUploadTransport === 'websocket'
                                ? styles.uploadTransportWs
                                : styles.uploadTransportHttp
                            }`}
                            title={
                              chunkUploadTransport === 'websocket'
                                ? `Chunks upload over ${liveStreamSocketCount || 'several'} parallel wss://…/chunks/stream connection(s) (Bee 2.8.1+). Auto picks WebSocket for larger files.`
                                : 'Chunks upload via parallel HTTP POST /chunks. Auto picks HTTP for smaller files.'
                            }
                          >
                            {chunkUploadTransport === 'websocket'
                              ? `WebSocket ×${liveStreamSocketCount || '…'}`
                              : 'HTTP chunks'}
                          </span>
                        ) : (
                          <span
                            className={`${styles.uploadMetaBadge} ${styles.uploadTransportPending}`}
                          >
                            Connecting…
                          </span>
                        ))}
                    </div>
                  )}
                </div>

                {/* Bee gateway health banner. Shown only when the node is
                    not OK so a healthy gateway adds zero visual noise. We
                    intentionally render it ABOVE the data-cannot-be-deleted
                    warning because a sick gateway is the more actionable
                    problem — the user can pick a different node, while the
                    data warning is informational. */}
                {beeNodeHealth.state.corsLimited && (
                  <div className={`${styles.healthBanner} ${styles.healthBannerWarn}`}>
                    <span className={styles.healthBannerTitle}>
                      ⚠️ Gateway health check blocked (CORS)
                    </span>
                    <button
                      type="button"
                      className={styles.healthBannerRetry}
                      onClick={beeNodeHealth.refresh}
                      disabled={beeNodeHealth.isProbing}
                    >
                      {beeNodeHealth.isProbing ? 'Checking…' : 'Retry'}
                    </button>
                    {beeNodeHealth.state.message && (
                      <div className={styles.healthBannerDetail}>{beeNodeHealth.state.message}</div>
                    )}
                  </div>
                )}

                {beeNodeHealth.state.status === 'unreachable' && (
                  <div className={`${styles.healthBanner} ${styles.healthBannerError}`}>
                    <span className={styles.healthBannerTitle}>
                      ⛔ Bee gateway unreachable
                    </span>
                    <button
                      type="button"
                      className={styles.healthBannerRetry}
                      onClick={beeNodeHealth.refresh}
                      disabled={beeNodeHealth.isProbing}
                    >
                      {beeNodeHealth.isProbing ? 'Checking…' : 'Retry'}
                    </button>
                    {beeNodeHealth.state.message && (
                      <div className={styles.healthBannerDetail}>
                        {beeNodeHealth.state.message}. Uploads will fail until the gateway
                        recovers.
                      </div>
                    )}
                  </div>
                )}

                {beeNodeHealth.state.status === 'unhealthy' && (
                  <div className={`${styles.healthBanner} ${styles.healthBannerWarn}`}>
                    <span className={styles.healthBannerTitle}>
                      ⚠️ Bee gateway unhealthy
                    </span>
                    <button
                      type="button"
                      className={styles.healthBannerRetry}
                      onClick={beeNodeHealth.refresh}
                      disabled={beeNodeHealth.isProbing}
                    >
                      {beeNodeHealth.isProbing ? 'Checking…' : 'Retry'}
                    </button>
                    {beeNodeHealth.state.message && (
                      <div className={styles.healthBannerDetail}>
                        {beeNodeHealth.state.message}. Uploads will fail until the gateway
                        recovers.
                      </div>
                    )}
                  </div>
                )}

                <div className={styles.uploadWarning} data-dropdown-ceiling>
                  Warning! Uploaded data cannot be deleted - it will be removed once the storage
                  has expired. Uploaded data exists publicly in the network - anyone who knows
                  the reference can access it.
                </div>
                {isNewStampCreated && (
                  <div className={styles.uploadWarning} data-dropdown-ceiling>
                    ⏱️ New storage created: It takes around up to 2 minutes before it becomes
                    accessible on the network.
                  </div>
                )}
                {/* Inline banner when the last upload attempt failed. Shown on
                    the ready/uploading form. Cleared when: user picks a new
                    file, opens upload from the stamp list (clearParentUploadError),
                    dismisses, or a new upload starts (status reset to Uploading). */}
                {statusMessage.isError && statusMessage.step === 'Error' && (
                  <div
                    className={`${styles.healthBanner} ${styles.healthBannerWarn}`}
                    data-dropdown-ceiling
                  >
                    <span className={styles.healthBannerTitle}>
                      ⚠️ {statusMessage.message}
                    </span>
                    <button
                      type="button"
                      className={styles.healthBannerRetry}
                      onClick={() =>
                        setStatusMessage({ step: '', message: '' })
                      }
                    >
                      Dismiss
                    </button>
                    {statusMessage.error && (
                      <div className={styles.healthBannerDetail}>
                        {statusMessage.error}
                      </div>
                    )}
                    {statusMessage.warning && (
                      <div className={styles.healthBannerDetail}>
                        {statusMessage.warning}
                      </div>
                    )}
                    {statusMessage.ignoreBackup && (
                      <button
                        type="button"
                        className={styles.healthBannerRetry}
                        onClick={() => {
                          const ig = statusMessage.ignoreBackup;
                          if (!ig) return;
                          if (
                            !window.confirm(
                              'Ignore the unreadable backup?\n\n' +
                                'Beeport then uses the counters saved in this browser, or the newest ' +
                                'older backup it can read. Those can miss the latest uploads.\n\n' +
                                'Only do this if no other device uploaded with this storage recently. ' +
                                'If one did, new uploads can overwrite its files.'
                            )
                          )
                            return;
                          setIgnoredUnreadableSocIndex(ig.batchId, ig.index);
                          setStatusMessage({ step: '', message: '' });
                        }}
                      >
                        Ignore backup and continue
                      </button>
                    )}
                  </div>
                )}
                {statusMessage.step === 'waiting_creation' ? (
                  <div className={styles.waitingMessage}>
                    <div className={styles.spinner}></div>
                    <p>{statusMessage.message}</p>
                  </div>
                ) : (
                  <div className={styles.uploadForm}>
                    {/* Upload-mode toggles. Each one is mutually exclusive
                        with the others (the onChange handlers below clear
                        sibling state when activated), matching how the
                        legacy 1.1.x UI behaved. */}
                    <div className={styles.checkboxWrapper}>
                      <input
                        type="checkbox"
                        id="multiple-files"
                        checked={isMultipleFiles}
                        onChange={e => {
                          setIsMultipleFiles(e.target.checked);
                          setSelectedFile(null);
                          setSelectedFiles([]);
                          setIsFolderUpload(false);
                          setIsNFTCollection(false);
                          setIsWebpageUpload(false);
                        }}
                        className={styles.checkbox}
                        disabled={uploadStep === 'uploading'}
                      />
                      <label htmlFor="multiple-files" className={styles.checkboxLabel}>
                        Multiple files separately (separate hashes)
                      </label>
                    </div>

                    <div className={styles.checkboxWrapper}>
                      <input
                        type="checkbox"
                        id="folder-upload"
                        checked={isFolderUpload}
                        onChange={e => {
                          setIsFolderUpload(e.target.checked);
                          if (e.target.checked) {
                            setIsWebpageUpload(true);
                          } else {
                            setIsWebpageUpload(false);
                          }
                          setSelectedFile(null);
                          setSelectedFiles([]);
                          setIsMultipleFiles(false);
                          setIsNFTCollection(false);
                        }}
                        className={styles.checkbox}
                        disabled={uploadStep === 'uploading'}
                      />
                      <label
                        htmlFor="folder-upload"
                        className={styles.checkboxLabel}
                        title="📁 Select an entire folder. Browser will ask for permission to access folder contents — this is normal security behaviour."
                      >
                        Multiple files in a folder (one hash, served as a website)
                      </label>
                    </div>

                    <div className={styles.fileInputWrapper}>
                      <input
                        type="file"
                        multiple={isMultipleFiles || isFolderUpload}
                        {...(isFolderUpload && { webkitdirectory: 'true' })}
                        onChange={e => {
                          const files = Array.from(e.target.files || []);
                          setStatusMessage(prev =>
                            prev.isError ? { step: '', message: '' } : prev
                          );
                          if (isFolderUpload) {
                            setSelectedFiles(files);
                            setSelectedFile(null);
                          } else if (isMultipleFiles) {
                            setSelectedFiles(files);
                            setSelectedFile(null);
                            setIsWebpageUpload(false);
                          } else {
                            const file = files[0] || null;
                            setSelectedFile(file);
                            setSelectedFiles([]);
                            if (!file || !isExtractableArchive(file.name)) {
                              setIsWebpageUpload(false);
                            }
                          }
                        }}
                        className={styles.fileInput}
                        disabled={uploadStep === 'uploading'}
                        id="file-upload"
                      />
                      <label htmlFor="file-upload" className={styles.fileInputLabel}>
                        {isFolderUpload
                          ? selectedFiles.length > 0
                            ? `Folder: ${
                                (selectedFiles[0] as File & { webkitRelativePath?: string })
                                  .webkitRelativePath?.split('/')[0] || 'folder'
                              } (${selectedFiles.length} files)`
                            : 'Select Folder (auto-index)'
                          : isMultipleFiles
                            ? selectedFiles.length > 0
                              ? `${selectedFiles.length} files selected`
                              : 'Choose files'
                            : selectedFile
                              ? selectedFile.name
                              : 'Choose file'}
                      </label>
                    </div>

                    {isMultipleFiles && selectedFiles.length > 0 && (
                      <div className={styles.fileList}>
                        <h4>Selected files:</h4>
                        <ul>
                          {selectedFiles.map((file, index) => (
                            <li key={index} className={styles.fileName}>
                              {file.name} ({formatFileSize(file.size)})
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {(selectedFile || selectedFiles.length > 0) && (
                      <div className={styles.fileSizeInfo}>
                        <div className={styles.fileSizeTotal}>
                          Total size: {formatFileSize(getTotalFileSize())}
                        </div>
                        {!exceedsMaximumUploadSize() && hasVeryLargeFiles() && (
                          <div className={styles.largeFileWarning}>
                            ⚠️ Large file (over 2 GB). The upload runs in this tab: keep it open
                            and do not let the computer sleep. If the upload stops, upload the
                            same file to the same storage again in this browser. Parts that were
                            already sent are skipped and use no extra storage.
                          </div>
                        )}
                        {exceedsMaximumUploadSize() && (
                          <div className={styles.errorMessage}>
                            ❌ Total upload size exceeds the maximum allowed of{' '}
                            {FILE_SIZE_CONFIG.maximumFileGB}GB. Pick smaller / fewer files.
                          </div>
                        )}
                      </div>
                    )}

                    {((!isMultipleFiles && selectedFile) ||
                      (isMultipleFiles && selectedFiles.length > 0) ||
                      (isFolderUpload && selectedFiles.length > 0) ||
                      (isNFTCollection && selectedFile)) && (
                      <div className={styles.dropdownWrapper}>
                        <label className={styles.dropdownLabel}>
                          Erasure Coding
                          <span
                            className={styles.tooltip}
                            title="Adds backup data so your file still opens if part of it gets lost on the network. A higher level protects more, but uses more of your storage. Small files use more extra storage than shown."
                          >
                            ?
                          </span>
                        </label>
                        <ErasureCodingDropdown
                          selectedLevel={redundancyLevel}
                          onLevelChange={setRedundancyLevel}
                          disabled={uploadStep === 'uploading'}
                        />
                      </div>
                    )}

                    {/* Single-file ZIP/GZ extras: serve uncompressed (extract
                        the archive locally and build a Mantaray manifest)
                        and the NFT-collection toggle. Same toggles as 1.1.x;
                        both feed into the new self-custody pipeline. */}
                    {!isMultipleFiles &&
                      !isFolderUpload &&
                      isExtractableArchive(selectedFile?.name) && (
                        <div className={styles.checkboxWrapper}>
                          <input
                            type="checkbox"
                            id="serve-uncompressed"
                            checked={serveUncompressed}
                            onChange={e => setServeUncompressed(e.target.checked)}
                            className={styles.checkbox}
                            disabled={uploadStep === 'uploading'}
                          />
                          <label htmlFor="serve-uncompressed" className={styles.checkboxLabel}>
                            Serve uncompressed
                            <span
                              className={styles.tooltip}
                              title="Extract the archive locally, upload each file as its own Mantaray fork. The folder will be browseable via index.html on the resulting reference."
                            >
                              ?
                            </span>
                          </label>
                        </div>
                      )}

                    {!isMultipleFiles &&
                      !isFolderUpload &&
                      selectedFile?.name.toLowerCase().endsWith('.zip') && (
                        <div className={styles.checkboxWrapper}>
                          <input
                            type="checkbox"
                            id="nft-collection"
                            checked={isNFTCollection}
                            onChange={e => {
                              setIsNFTCollection(e.target.checked);
                              if (e.target.checked) {
                                setServeUncompressed(false);
                              }
                            }}
                            className={styles.checkbox}
                            disabled={uploadStep === 'uploading'}
                          />
                          <label htmlFor="nft-collection" className={styles.checkboxLabel}>
                            Upload NFT collection
                            <span
                              className={styles.tooltip}
                              title="Upload a ZIP file containing 'images' and 'json' folders. Images are uploaded as one Mantaray collection; JSON metadata is rewritten to point at bzz.link URLs and uploaded as a second collection."
                            >
                              ?
                            </span>
                          </label>
                        </div>
                      )}

                    <button
                      onClick={handleFileUpload}
                      disabled={
                        (isMultipleFiles || isFolderUpload
                          ? selectedFiles.length === 0
                          : !selectedFile) ||
                        uploadStep === 'uploading' ||
                        exceedsMaximumUploadSize() ||
                        // Block uploads when we KNOW the gateway is broken.
                        // 'unknown' (no probe yet) and 'checking' do NOT
                        // block — we'd rather let an early upload through
                        // than block on a slow first probe.
                        beeNodeHealth.state.status === 'unreachable' ||
                        beeNodeHealth.state.status === 'unhealthy'
                      }
                      className={styles.uploadButton}
                    >
                      {uploadStep === 'uploading' ? (
                        <>
                          <div className={styles.smallSpinner}></div>
                          {statusMessage.step === 'Uploading'
                            ? isDistributing
                              ? 'Distributing file chunks...'
                              : uploadWaitLabel(statusMessage.message, uploadProgress) ??
                                `Uploading... ${uploadProgress.toFixed(1)}%`
                            : 'Processing...'}
                        </>
                      ) : isMultipleFiles ? (
                        `Upload ${selectedFiles.length} files`
                      ) : isFolderUpload ? (
                        `Upload folder (${selectedFiles.length} files)`
                      ) : isNFTCollection ? (
                        'Upload NFT collection'
                      ) : (
                        'Upload'
                      )}
                    </button>
                    {uploadStep === 'uploading' && (
                      <>
                        {!isDistributing ? (
                          // Show the regular progress bar during upload
                          <div className={styles.progressBarContainer}>
                            <div
                              className={styles.progressBar}
                              style={{ width: `${uploadProgress}%` }}
                            />
                          </div>
                        ) : (
                          // Show the distribution animation when distributing to Swarm
                          <div className={styles.distributionContainer}>
                            {/* Center cube (source node) */}
                            <div className={styles.centerNode}></div>

                            {/* Target nodes (cubes) */}
                            <div className={`${styles.node} ${styles.node1}`}></div>
                            <div className={`${styles.node} ${styles.node2}`}></div>
                            <div className={`${styles.node} ${styles.node3}`}></div>
                            <div className={`${styles.node} ${styles.node4}`}></div>
                            <div className={`${styles.node} ${styles.node5}`}></div>
                            <div className={`${styles.node} ${styles.node6}`}></div>
                            <div className={`${styles.node} ${styles.node7}`}></div>
                            <div className={`${styles.node} ${styles.node8}`}></div>

                            {/* Chunks being distributed */}
                            <div className={`${styles.chunk} ${styles.chunk1}`}></div>
                            <div className={`${styles.chunk} ${styles.chunk2}`}></div>
                            <div className={`${styles.chunk} ${styles.chunk3}`}></div>
                            <div className={`${styles.chunk} ${styles.chunk4}`}></div>
                            <div className={`${styles.chunk} ${styles.chunk5}`}></div>
                            <div className={`${styles.chunk} ${styles.chunk6}`}></div>
                            <div className={`${styles.chunk} ${styles.chunk7}`}></div>
                            <div className={`${styles.chunk} ${styles.chunk8}`}></div>
                          </div>
                        )}
                      </>
                    )}
                  </div>
                )}
              </div>
            )}

            {uploadStep === 'complete' && (
              <div className={styles.successMessage}>
                <div className={styles.successIcon}>✓</div>
                <h3>
                  {multiFileResults.length > 0
                    ? 'Upload Complete!'
                    : nftCollectionResult
                      ? 'NFT Collection Uploaded Successfully!'
                      : 'Upload Successful!'}
                </h3>

                {stateBackupFailed && (
                  <div className={styles.stateBackupWarning}>
                    Your upload is complete, but the storage state could not be saved to
                    Swarm. Other browsers cannot use this storage until a later upload
                    from this browser saves it.
                  </div>
                )}

                {/* Multi-file: list each file with its own reference. */}
                {multiFileResults.length > 0 ? (
                  <div className={styles.multiFileResults}>
                    {multiFileResults.map((result, index) => (
                      <div
                        key={index}
                        className={`${styles.fileResult} ${
                          result.success ? styles.success : styles.error
                        }`}
                      >
                        <div className={styles.fileResultHeader}>
                          <span className={styles.fileResultName}>{result.filename}</span>
                          <span
                            className={`${styles.fileResultStatus} ${
                              result.success ? styles.success : styles.error
                            }`}
                          >
                            {result.success ? 'Success' : 'Failed'}
                          </span>
                        </div>
                        {result.success && result.reference && (
                          <>
                            <div className={styles.referenceCopyWrapper}>
                              <code
                                className={`${styles.referenceCode} ${styles.fileResultReferenceCode}`}
                                onClick={e => {
                                  navigator.clipboard.writeText(result.reference || '');
                                  const el = e.currentTarget;
                                  el.setAttribute('data-copied', 'true');
                                  setTimeout(() => {
                                    el.setAttribute('data-copied', 'false');
                                  }, 2000);
                                }}
                                title="Click to copy reference"
                                data-copied="false"
                              >
                                {result.reference}
                              </code>
                            </div>
                            <div className={styles.fileResultLinkButtons}>
                              <button
                                type="button"
                                className={styles.fileResultLink}
                                onClick={e => {
                                  navigator.clipboard.writeText(
                                    getFileReferenceUrl(
                                      beeApiUrl,
                                      result.reference || '',
                                      result.filename
                                    )
                                  );
                                  const button = e.currentTarget;
                                  const originalText = button.textContent;
                                  button.textContent = 'Copied!';
                                  setTimeout(() => {
                                    button.textContent = originalText;
                                  }, 2000);
                                }}
                              >
                                Copy link
                              </button>
                              <a
                                href={getFileReferenceUrl(
                                  beeApiUrl,
                                  result.reference || '',
                                  result.filename
                                )}
                                target="_blank"
                                rel="noopener noreferrer"
                                className={styles.fileResultLink}
                              >
                                Open link
                              </a>
                            </div>
                          </>
                        )}
                        {!result.success && result.error && (
                          <div className={styles.fileResultError}>{result.error}</div>
                        )}
                      </div>
                    ))}
                  </div>
                ) : nftCollectionResult ? (
                  // NFT collection: two references with their own copy/open
                  // controls. Mirrors the old custodial UI exactly so any
                  // downstream NFT-deploy scripts that screen-scrape this
                  // panel keep working.
                  <div className={styles.nftCollectionResults}>
                    <div className={styles.nftCollectionSummary}>
                      <p>
                        {nftCollectionResult.totalImages} images and{' '}
                        {nftCollectionResult.totalMetadata} metadata files processed
                      </p>
                    </div>

                    <div className={styles.nftReferenceGroup}>
                      {(() => {
                        const base = beeApiUrl.endsWith('/')
                          ? `${beeApiUrl}bzz/`
                          : `${beeApiUrl}/bzz/`;
                        const stripHexLocal = (h: string) =>
                          h.startsWith('0x') ? h.slice(2) : h;
                        const imagesRef = stripHexLocal(nftCollectionResult.imagesReference);
                        const metadataRef = stripHexLocal(
                          nftCollectionResult.metadataReference
                        );
                        return (
                          <>
                            <div className={styles.referenceBox}>
                              <p>
                                <strong>Images Reference:</strong>
                              </p>
                              <div className={styles.referenceCopyWrapper}>
                                <code
                                  className={styles.referenceCode}
                                  onClick={() => {
                                    navigator.clipboard.writeText(imagesRef);
                                  }}
                                  data-copied="false"
                                >
                                  {imagesRef}
                                </code>
                              </div>
                              <div className={styles.linkButtonsContainer}>
                                <button
                                  className={`${styles.referenceLink} ${styles.copyLinkButton}`}
                                  onClick={() => {
                                    navigator.clipboard.writeText(`${base}${imagesRef}/`);
                                  }}
                                >
                                  Copy images link
                                </button>
                                <a
                                  href={`${base}${imagesRef}/`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className={styles.referenceLink}
                                >
                                  View images
                                </a>
                              </div>
                            </div>

                            <div className={styles.referenceBox}>
                              <p>
                                <strong>Metadata Reference:</strong>
                              </p>
                              <div className={styles.referenceCopyWrapper}>
                                <code
                                  className={styles.referenceCode}
                                  onClick={() => {
                                    navigator.clipboard.writeText(metadataRef);
                                  }}
                                  data-copied="false"
                                >
                                  {metadataRef}
                                </code>
                              </div>
                              <div className={styles.linkButtonsContainer}>
                                <button
                                  className={`${styles.referenceLink} ${styles.copyLinkButton}`}
                                  onClick={() => {
                                    navigator.clipboard.writeText(`${base}${metadataRef}/`);
                                  }}
                                >
                                  Copy metadata link
                                </button>
                                <a
                                  href={`${base}${metadataRef}/`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className={styles.referenceLink}
                                >
                                  View metadata
                                </a>
                              </div>
                            </div>

                            <div className={styles.nftPathHint}>
                              <p className={styles.nftPathHintTitle}>How to load each token file</p>
                              <p className={styles.nftPathHintGatewayLead}>
                                Example URLs (swap{' '}
                                <code className={styles.nftPathHintCode}>1.json</code> /{' '}
                                <code className={styles.nftPathHintCode}>1.png</code> for your
                                filenames):
                              </p>
                              <div className={styles.nftPathHintGatewayLinks}>
                                <a
                                  href={`${base}${metadataRef}/1.json`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className={styles.nftPathHintLink}
                                >
                                  {base}
                                  {metadataRef}/1.json
                                </a>
                                <a
                                  href={`${base}${imagesRef}/1.png`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className={styles.nftPathHintLink}
                                >
                                  {base}
                                  {imagesRef}/1.png
                                </a>
                              </div>
                            </div>
                          </>
                        );
                      })()}
                    </div>
                  </div>
                ) : (
                  <div className={styles.referenceBox}>
                    <p>Reference:</p>
                    <div className={styles.referenceCopyWrapper}>
                      <code
                        className={styles.referenceCode}
                        onClick={() => {
                          navigator.clipboard.writeText(statusMessage.reference || '');
                          // Show a temporary "Copied!" message by using a data attribute
                          const codeEl = document.querySelector(`.${styles.referenceCode}`);
                          if (codeEl) {
                            codeEl.setAttribute('data-copied', 'true');
                            setTimeout(() => {
                              codeEl.setAttribute('data-copied', 'false');
                            }, 2000);
                          }
                        }}
                        data-copied="false"
                      >
                        {statusMessage.reference}
                      </code>
                    </div>
                    {(() => {
                      // Resolve the retrieval URL against the same Bee node we
                      // uploaded to, not the hard-coded public gateway. When a
                      // user is talking to their own bee (e.g. localhost:1633)
                      // the chunks exist there first; the public gateway can't
                      // serve them until they propagate. So the link must
                      // follow `beeApiUrl`.
                      const base = beeApiUrl.endsWith('/')
                        ? `${beeApiUrl}bzz/`
                        : `${beeApiUrl}/bzz/`;
                      const retrievalUrl =
                        statusMessage.filename && !isArchiveFile(statusMessage.filename)
                          ? `${base}${statusMessage.reference}/${encodeURIComponent(statusMessage.filename)}`
                          : `${base}${statusMessage.reference}/`;
                      return (
                        <div className={styles.linkButtonsContainer}>
                          <button
                            className={`${styles.referenceLink} ${styles.copyLinkButton}`}
                            onClick={() => {
                              navigator.clipboard.writeText(retrievalUrl);
                              const button = document.querySelector(`.${styles.copyLinkButton}`);
                              if (button) {
                                const originalText = button.textContent;
                                button.textContent = 'Link copied!';
                                setTimeout(() => {
                                  button.textContent = originalText;
                                }, 2000);
                              }
                            }}
                          >
                            Copy link
                          </button>
                          <a
                            href={retrievalUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className={styles.referenceLink}
                          >
                            Open link
                          </a>
                        </div>
                      );
                    })()}
                  </div>
                )}

                {uploadStampInfo && multiFileResults.length === 0 && !nftCollectionResult && (
                  <div className={styles.stampInfoBox}>
                    <h4>Storage Details</h4>
                    <div className={styles.stampDetails}>
                      <div className={styles.stampDetail}>
                        <span>Utilization:</span>
                        <span>
                          {Math.min(
                            100,
                            stampUtilizationPercent(uploadStampInfo)
                          ).toFixed(2)}
                          %
                        </span>
                      </div>
                      <div className={styles.stampDetail}>
                        <span>Total Size:</span>
                        <span>{uploadStampInfo.totalSize}</span>
                      </div>
                      <div className={styles.stampDetail}>
                        <span>Created:</span>
                        <span>{uploadStampInfo.createdDate || 'Unknown'}</span>
                      </div>
                      <div className={styles.stampDetail}>
                        <span>Expires in:</span>
                        <span>{formatExpiryTime(uploadStampInfo.batchTTL)}</span>
                      </div>
                    </div>
                    <div className={styles.utilizationBarContainer}>
                      <div
                        className={styles.utilizationBar}
                        style={{
                          width: `${Math.min(
                            100,
                            stampUtilizationPercent(uploadStampInfo)
                          ).toFixed(2)}%`,
                        }}
                      ></div>
                    </div>
                  </div>
                )}

                <button
                  type="button"
                  className={styles.closeSuccessButton}
                  onClick={dismissStatusOverlay}
                >
                  Close
                </button>
              </div>
            )}

            {topUpCompleted && (
              <div className={styles.successMessage}>
                <div className={styles.successIcon}>✓</div>
                <h3>Batch Topped Up Successfully!</h3>
                <div className={styles.referenceBox}>
                  <p>Batch ID:</p>
                  <div className={styles.referenceCopyWrapper}>
                    <code
                      className={styles.referenceCode}
                      onClick={() => {
                        navigator.clipboard.writeText(topUpInfo?.batchId || '');
                        // Show a temporary "Copied!" message
                        const codeEl = document.querySelector(`.${styles.referenceCode}`);
                        if (codeEl) {
                          codeEl.setAttribute('data-copied', 'true');
                          setTimeout(() => {
                            codeEl.setAttribute('data-copied', 'false');
                          }, 2000);
                        }
                      }}
                      data-copied="false"
                    >
                      {topUpInfo?.batchId}
                    </code>
                  </div>
                </div>

                <div className={styles.stampInfoBox}>
                  <h4>Top-Up Details</h4>
                  <div className={styles.stampDetails}>
                    <div className={styles.stampDetail}>
                      <span>Added Duration:</span>
                      <span>{topUpInfo?.days} days</span>
                    </div>
                    <div className={styles.stampDetail}>
                      <span>Cost:</span>
                      <span>${Number(topUpInfo?.cost || 0).toFixed(2)}</span>
                    </div>
                  </div>
                  <div className={styles.updateDelayNotice}>
                    ⏱️ It will take a few minutes for the storage expiry to be updated
                  </div>
                </div>

                <button
                  type="button"
                  className={styles.closeSuccessButton}
                  onClick={() => {
                    dismissStatusOverlay();

                    // Clear the topup parameter from URL and return to clean state
                    if (typeof window !== 'undefined') {
                      const url = new URL(window.location.href);
                      if (url.searchParams.has('topup')) {
                        // Remove the topup parameter and navigate to clean URL
                        window.location.href = window.location.origin;
                      }
                    }
                  }}
                >
                  Close
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

export default SwapComponent;
