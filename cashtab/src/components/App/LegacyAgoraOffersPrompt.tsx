// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import React, { useContext, useEffect, useRef, useState } from 'react';
import styled from 'styled-components';
import { toast } from 'react-toastify';
import { AgoraOffer } from 'ecash-agora';
import Modal from 'components/Common/Modal';
import { findLegacyAgoraOffers } from 'components/Agora/legacyOffers';
import { WalletContext, isWalletContextLoaded } from 'wallet/context';
import { SlpDecimals, decimalizeTokenAmount } from 'wallet';
import { confirmBiometricBroadcast } from 'services/biometricLockService';

export const LEGACY_AGORA_MODAL_TITLE_SINGULAR = 'Legacy Agora offer detected';
export const LEGACY_AGORA_MODAL_TITLE_PLURAL = 'Legacy Agora offers detected';

const OfferList = styled.ul`
    list-style: none;
    padding: 0;
    margin: 12px 0 0 0;
    display: flex;
    flex-direction: column;
    gap: 6px;
    text-align: left;
    font-size: var(--text-sm);
    color: ${props => props.theme.primaryText};
`;

const OfferItem = styled.li`
    padding: 8px 10px;
    border-radius: 6px;
    background: ${props => props.theme.primaryBackground};
    word-break: break-word;
`;

/**
 * On app load (and wallet switch), query Chronik's agora plugin for
 * unspent pre-5.0 legacy Agora offers for the active wallet, and
 * prompt the user to cancel them so their tokens are returned.
 */
const LegacyAgoraOffersPrompt: React.FC = () => {
    const context = useContext(WalletContext);
    const [legacyOffers, setLegacyOffers] = useState<AgoraOffer[]>([]);
    const [isCanceling, setIsCanceling] = useState<boolean>(false);
    const checkedAddressesRef = useRef<Set<string>>(new Set());
    const inFlightAddressesRef = useRef<Set<string>>(new Set());
    const cancelInFlightRef = useRef<Set<string>>(new Set());
    const dismissedAddressesRef = useRef<Set<string>>(new Set());

    const isLoaded = isWalletContextLoaded(context);
    const chronik = isLoaded ? context.chronik : undefined;
    const ecashWallet = isLoaded ? context.ecashWallet : null;
    const cashtabLoaded = isLoaded ? context.cashtabLoaded : false;
    const loading = isLoaded ? context.loading : true;
    const activeAddress = ecashWallet?.address;
    const activeAddressRef = useRef<string | undefined>(activeAddress);
    activeAddressRef.current = activeAddress;
    const legacyOffersRef = useRef<AgoraOffer[]>(legacyOffers);
    legacyOffersRef.current = legacyOffers;
    const prevAddressRef = useRef<string | undefined>(activeAddress);

    useEffect(() => {
        if (
            !isLoaded ||
            !cashtabLoaded ||
            loading ||
            !chronik ||
            !ecashWallet ||
            !activeAddress
        ) {
            return;
        }

        if (
            checkedAddressesRef.current.has(activeAddress) ||
            inFlightAddressesRef.current.has(activeAddress) ||
            dismissedAddressesRef.current.has(activeAddress)
        ) {
            return;
        }

        let cancelled = false;
        inFlightAddressesRef.current.add(activeAddress);

        void (async () => {
            try {
                const offers = await findLegacyAgoraOffers(
                    chronik,
                    ecashWallet,
                );
                if (
                    cancelled ||
                    activeAddressRef.current !== activeAddress ||
                    dismissedAddressesRef.current.has(activeAddress)
                ) {
                    return;
                }
                checkedAddressesRef.current.add(activeAddress);
                if (offers.length > 0) {
                    setLegacyOffers(offers);
                }
            } catch {
                // Never block app load if the legacy offer scan fails.
            } finally {
                inFlightAddressesRef.current.delete(activeAddress);
            }
        })();

        return () => {
            cancelled = true;
            inFlightAddressesRef.current.delete(activeAddress);
        };
    }, [isLoaded, cashtabLoaded, loading, chronik, ecashWallet, activeAddress]);

    // Clear modal if user switches to a different wallet, and allow re-scanning
    // the previous wallet later if it still had unresolved (undismissed) offers.
    useEffect(() => {
        const prevAddress = prevAddressRef.current;
        prevAddressRef.current = activeAddress;
        if (
            prevAddress !== undefined &&
            prevAddress !== activeAddress &&
            legacyOffersRef.current.length > 0 &&
            !dismissedAddressesRef.current.has(prevAddress)
        ) {
            checkedAddressesRef.current.delete(prevAddress);
        }
        setLegacyOffers([]);
        setIsCanceling(false);
    }, [activeAddress]);

    if (!isLoaded || !ecashWallet || legacyOffers.length === 0) {
        return null;
    }

    const { cashtabState, update, refreshTransactionHistory } = context;
    const { settings, cashtabCache } = cashtabState;

    const handleLater = (): void => {
        if (
            isCanceling ||
            (activeAddress !== undefined &&
                cancelInFlightRef.current.has(activeAddress))
        ) {
            return;
        }
        if (activeAddress) {
            dismissedAddressesRef.current.add(activeAddress);
        }
        setLegacyOffers([]);
    };

    const handleCancelOffers = async (): Promise<void> => {
        const cancelAddress = activeAddress;
        if (
            isCanceling ||
            cancelAddress === undefined ||
            cancelInFlightRef.current.has(cancelAddress)
        ) {
            return;
        }

        const cancelWallet = ecashWallet;
        const offersToCancel = legacyOffers;

        cancelInFlightRef.current.add(cancelAddress);
        setIsCanceling(true);

        try {
            if (
                !(await confirmBiometricBroadcast(
                    settings,
                    'Authorize Agora cancel',
                ))
            ) {
                return;
            }

            if (activeAddressRef.current !== cancelAddress) {
                checkedAddressesRef.current.delete(cancelAddress);
                return;
            }

            const satsPerKb = BigInt(settings.satsPerKb);
            const failedOffers: AgoraOffer[] = [];
            let canceledCount = 0;
            let lastError: unknown;

            for (const offer of offersToCancel) {
                try {
                    const broadcastResult = await offer.cancel({
                        wallet: cancelWallet,
                        feePerKb: satsPerKb,
                    });
                    if (!broadcastResult.success) {
                        throw new Error(
                            `Cancel transaction failed: ${broadcastResult.errors?.join(', ')}`,
                        );
                    }
                    canceledCount += 1;
                } catch (err) {
                    lastError = err;
                    failedOffers.push(offer);
                }
            }

            const stillSameWallet = activeAddressRef.current === cancelAddress;

            if (canceledCount > 0) {
                toast.success(
                    canceledCount === 1
                        ? 'Canceled legacy Agora offer'
                        : `Canceled ${canceledCount} legacy Agora offers`,
                );
                if (stillSameWallet) {
                    void update();
                    void refreshTransactionHistory();
                }
            }

            if (failedOffers.length > 0) {
                if (stillSameWallet) {
                    setLegacyOffers(failedOffers);
                } else {
                    checkedAddressesRef.current.delete(cancelAddress);
                }
                console.error('Error canceling legacy Agora offer', lastError);
                toast.error(`${lastError}`);
            } else if (stillSameWallet) {
                setLegacyOffers([]);
            }
        } finally {
            cancelInFlightRef.current.delete(cancelAddress);
            if (activeAddressRef.current === cancelAddress) {
                setIsCanceling(false);
            }
        }
    };

    const formatOfferLabel = (offer: AgoraOffer): string => {
        const cachedToken = cashtabCache.tokens.get(offer.token.tokenId);
        if (cachedToken !== undefined) {
            const amount = decimalizeTokenAmount(
                offer.token.atoms.toString(),
                cachedToken.genesisInfo.decimals as SlpDecimals,
            );
            const label =
                cachedToken.genesisInfo.tokenTicker ||
                cachedToken.genesisInfo.tokenName;
            return `${amount} ${label}`;
        }
        const shortId = `${offer.token.tokenId.slice(0, 8)}...${offer.token.tokenId.slice(-6)}`;
        return `${offer.token.atoms.toString()} atoms (${shortId})`;
    };

    const isMultiple = legacyOffers.length > 1;
    const title = isMultiple
        ? LEGACY_AGORA_MODAL_TITLE_PLURAL
        : LEGACY_AGORA_MODAL_TITLE_SINGULAR;
    const description = isMultiple
        ? `You have ${legacyOffers.length} legacy Agora offers that are no longer listed on the order book. Click OK to cancel them and return your tokens to your wallet.`
        : 'You have a legacy Agora offer that is no longer listed on the order book. Click OK to cancel it and return your tokens to your wallet.';

    return (
        <Modal
            title={title}
            description={description}
            handleOk={handleCancelOffers}
            handleCancel={handleLater}
            showCancelButton
            isConfirmLoading={isCanceling}
            okText="OK"
            cancelText="Later"
        >
            <OfferList>
                {legacyOffers.map(offer => (
                    <OfferItem
                        key={`${offer.outpoint.txid}:${offer.outpoint.outIdx}`}
                    >
                        {formatOfferLabel(offer)}
                    </OfferItem>
                ))}
            </OfferList>
        </Modal>
    );
};

export default LegacyAgoraOffersPrompt;
