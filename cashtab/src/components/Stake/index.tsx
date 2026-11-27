// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

/**
 * Stake screen
 *
 * A dedicated, plain-language flow for the most common Agora action in
 * Cashtab: staking XEC (buying XECX from the minter) and unstaking
 * (redeeming XECX 1:1 for XEC through the sweeper hot wallet).
 *
 * The token page still offers the full order book, listing, and the
 * XECX → FIRMA path; this screen hides Agora's encoding details behind
 * "XEC in, XECX out" amounts.
 */

import React, { useCallback, useContext, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { toast } from 'react-toastify';
import { toHex } from 'ecash-lib';
import { ChronikClient } from 'chronik-client';
import { Wallet } from 'ecash-wallet';
import { Agora, AgoraPartial, getAgoraPaymentAction } from 'ecash-agora';
import { WalletContext, isWalletContextLoaded } from 'wallet/context';
import {
    decimalizeTokenAmount,
    DUMMY_KEYPAIR,
    toXec,
    undecimalizeTokenAmount,
} from 'wallet';
import {
    decimalizedTokenQtyToLocaleFormat,
    formatAmountFromWire,
    normalizeDecimalInput,
    toFormattedXec,
} from 'formatting';
import { getUserLocale } from 'helpers';
import appConfig from 'config/app';
import { XECX_SWEEPER_ADDRESS } from 'constants/tokens';
import { confirmBiometricBroadcast } from 'services/biometricLockService';
import { SendTokenInput } from 'components/Common/Inputs';
import PrimaryButton from 'components/Common/Buttons';
import Modal from 'components/Common/Modal';
import { Alert, Info } from 'components/Common/Atoms';
import { InlineLoader } from 'components/Common/Spinner';
import {
    PercentageButton,
    PercentageButtonsRow,
} from 'components/Agora/OrderBook/styled';
import {
    PartialOffer,
    prepareBuyableOffers,
} from 'components/Agora/partialOffers';
import { showInstantRedeemToast } from 'components/Etokens/RedeemToast';
import {
    createPendingRedeem,
    isHotWalletCoveredRedeem,
} from 'components/Etokens/pendingRedeems';
import {
    REDEEM_PERCENT_OPTIONS,
    redeemAmountForPercent,
} from 'components/Etokens/redeemAmounts';
import {
    getFiatValueBucket,
    trackEvent,
} from 'components/Common/GoogleAnalytics';
import StakeHero from 'components/Stake/StakeHero';
import {
    estimateMonthlyRewardXec,
    formatPremiumPercent,
    formatStakePrice,
    getBestStakePremiumBps,
    getBreakEvenDays,
    getMaxStakeSats,
    getMinStakeSats,
    getStakePremiumBps,
    hasFeeHeadroom,
    getStakeFeeReserveSats,
    quoteStake,
    StakeQuote,
    XECX_DAILY_REWARD_MIN_ATOMS,
    XECX_DECIMALS,
    XECX_TOKEN_TYPE,
    XECX_UNSTAKE_PRICE_NANOSATS_PER_ATOM,
} from 'components/Stake/stakeQuote';
import {
    FooterLinks,
    Hint,
    ModeBtn,
    ModeSwitch,
    PositionCol,
    PositionRow,
    StakeCtn,
    StakeForm,
    SummaryRow,
} from './styled';
import CashtabSettings from 'config/CashtabSettings';

type StakeMode = 'stake' | 'unstake';

const XECX_TOKEN_ID = appConfig.vipTokens.xecx.tokenId;

/** Format sats (or XECX atoms, same 2 decimals) for display. */
const formatTwoDecimals = (atoms: bigint, userLocale: string): string =>
    decimalizedTokenQtyToLocaleFormat(
        decimalizeTokenAmount(atoms.toString(), XECX_DECIMALS),
        userLocale,
    );

/** Parse a locale-formatted 2-decimal amount to atoms, or null. */
const parseTwoDecimals = (value: string, userLocale: string): null | bigint => {
    const normalized = normalizeDecimalInput(value, userLocale);
    if (normalized === '' || !/^\d*\.?\d*$/.test(normalized)) {
        return null;
    }
    try {
        return BigInt(undecimalizeTokenAmount(normalized, XECX_DECIMALS));
    } catch {
        return null;
    }
};

const toInputValue = (atoms: bigint, userLocale: string): string =>
    formatAmountFromWire(
        decimalizeTokenAmount(atoms.toString(), XECX_DECIMALS),
        userLocale,
    );

interface StakeScreenProps {
    agora: Agora;
    chronik: ChronikClient;
    ecashWallet: Wallet;
    settings: CashtabSettings;
    fiatPrice: null | number;
    xecxApy: null | number;
    /** Decimalized XECX balance string, or undefined if none */
    xecxBalance: undefined | string;
}

const StakeScreen: React.FC<StakeScreenProps> = ({
    agora,
    chronik,
    ecashWallet,
    settings,
    fiatPrice,
    xecxApy,
    xecxBalance,
}) => {
    const userLocale = getUserLocale(navigator);
    const [searchParams] = useSearchParams();
    const [mode, setMode] = useState<StakeMode>(
        searchParams.get('mode') === 'unstake' ? 'unstake' : 'stake',
    );

    const balanceSats = BigInt(ecashWallet.balanceSats);
    const walletPkHex = toHex(ecashWallet.pk);
    const xecxBalanceAtoms =
        typeof xecxBalance === 'string'
            ? BigInt(undecimalizeTokenAmount(xecxBalance, XECX_DECIMALS))
            : 0n;

    // Stake state
    const [offers, setOffers] = useState<null | PartialOffer[]>(null);
    const [offersError, setOffersError] = useState(false);
    const [stakeInput, setStakeInput] = useState('');
    const [showStakeConfirm, setShowStakeConfirm] = useState(false);

    // Unstake state
    const [unstakeInput, setUnstakeInput] = useState('');
    const [sweeperSats, setSweeperSats] = useState<null | bigint>(null);
    const [unstakeOffer, setUnstakeOffer] = useState<null | AgoraPartial>(null);

    const [isBusy, setIsBusy] = useState(false);

    const loadOffers = useCallback(async () => {
        setOffersError(false);
        try {
            const active = await agora.activeOffersByTokenId(XECX_TOKEN_ID);
            setOffers(
                prepareBuyableOffers(
                    active,
                    XECX_TOKEN_ID,
                    // Affordability is checked per amount by quoteStake, so
                    // the isUnaffordable flag (and balance) is not needed
                    0,
                    walletPkHex,
                ),
            );
        } catch (err) {
            console.error('Error loading XECX offers', err);
            setOffersError(true);
            setOffers([]);
        }
    }, [agora, walletPkHex]);

    const loadSweeperBalance = useCallback(async () => {
        try {
            const { utxos } = await chronik
                .address(XECX_SWEEPER_ADDRESS)
                .utxos();
            setSweeperSats(utxos.reduce((sum, utxo) => sum + utxo.sats, 0n));
        } catch (err) {
            console.error('Error getting XECX sweeper balance', err);
            setSweeperSats(null);
        }
    }, [chronik]);

    useEffect(() => {
        loadOffers();
        loadSweeperBalance();
    }, [loadOffers, loadSweeperBalance]);

    // ---- Stake ----

    const minStakeSats =
        offers !== null ? getMinStakeSats(offers, walletPkHex) : null;
    const maxStakeSats =
        offers !== null ? getMaxStakeSats(offers, walletPkHex) : null;

    const feeReserveSats = getStakeFeeReserveSats(
        ecashWallet.spendableSatsOnlyUtxos().length,
        BigInt(settings.satsPerKb),
    );
    const stakeBudgetSats = parseTwoDecimals(stakeInput, userLocale);
    let stakeQuote: null | StakeQuote = null;
    let stakeError: false | string = false;
    if (stakeBudgetSats !== null && stakeBudgetSats > 0n && offers !== null) {
        if (stakeBudgetSats > balanceSats) {
            stakeError = `You have ${toFormattedXec(
                Number(balanceSats),
                userLocale,
            )} XEC available`;
        } else if (minStakeSats !== null && stakeBudgetSats < minStakeSats) {
            stakeError = `Minimum stake is ${formatTwoDecimals(
                minStakeSats,
                userLocale,
            )} XEC`;
        } else {
            stakeQuote = quoteStake(offers, stakeBudgetSats, walletPkHex);
            if (stakeQuote === null) {
                stakeError = 'No staking offer can fill this amount right now';
            } else if (
                !hasFeeHeadroom(
                    stakeQuote.askedSats,
                    balanceSats,
                    feeReserveSats,
                )
            ) {
                stakeError = `Leave at least ${formatTwoDecimals(
                    feeReserveSats,
                    userLocale,
                )} XEC for the network fee`;
                stakeQuote = null;
            }
        }
    }

    const onMaxStake = () => {
        if (offers === null) {
            return;
        }
        const budget = balanceSats - feeReserveSats;
        const quote =
            budget > 0n ? quoteStake(offers, budget, walletPkHex) : null;
        if (quote === null) {
            toast.error(
                minStakeSats !== null
                    ? `Minimum stake is ${formatTwoDecimals(
                          minStakeSats,
                          userLocale,
                      )} XEC`
                    : 'No staking offers available right now',
            );
            return;
        }
        setStakeInput(toInputValue(quote.askedSats, userLocale));
    };

    const stake = async () => {
        if (stakeQuote === null) {
            return;
        }
        const quote = stakeQuote;
        setShowStakeConfirm(false);
        setIsBusy(true);
        const analytics = {
            token: 'XECX',
            source: 'stake',
            value_bucket: getFiatValueBucket(
                fiatPrice !== null
                    ? toXec(Number(quote.askedSats)) * fiatPrice
                    : null,
            ),
        };
        try {
            if (
                !(await confirmBiometricBroadcast(settings, 'Authorize stake'))
            ) {
                return;
            }
            const result = await quote.offer.take({
                wallet: ecashWallet,
                covenantSk: DUMMY_KEYPAIR.sk,
                covenantPk: DUMMY_KEYPAIR.pk,
                acceptedAtoms: quote.acceptedAtoms,
                feePerKb: BigInt(settings.satsPerKb),
            });
            if (!result.success) {
                throw new Error(
                    `Stake transaction failed: ${result.errors?.join(', ')}`,
                );
            }
            trackEvent('agora_buy_success', analytics);
            toast.success(
                `Staked ${formatTwoDecimals(
                    quote.askedSats,
                    userLocale,
                )} XEC. Rewards are paid daily in XEC.`,
            );
            setStakeInput('');
            loadOffers();
        } catch (err) {
            console.error('Error staking XEC', err);
            trackEvent('agora_buy_failure', analytics);
            toast.error(`${err}`);
            // The offer may have been taken by someone else. Reload before
            // allowing a retry; clearing offers disables Stake until then.
            setOffers(null);
            loadOffers();
        } finally {
            setIsBusy(false);
        }
    };

    // ---- Unstake ----

    const unstakeAtoms = parseTwoDecimals(unstakeInput, userLocale);
    let unstakeError: false | string = false;
    if (unstakeAtoms !== null && unstakeAtoms > 0n) {
        if (unstakeAtoms > xecxBalanceAtoms) {
            unstakeError = `You have ${formatTwoDecimals(
                xecxBalanceAtoms,
                userLocale,
            )} XECX staked`;
        } else if (unstakeAtoms < BigInt(appConfig.dustSats)) {
            unstakeError = `Minimum unstake is ${formatTwoDecimals(
                BigInt(appConfig.dustSats),
                userLocale,
            )} XECX`;
        }
    }
    const canUnstake =
        unstakeAtoms !== null && unstakeAtoms > 0n && unstakeError === false;
    const xecxBalanceNum = Number(xecxBalance ?? 0);

    const previewUnstake = async () => {
        if (!canUnstake || unstakeAtoms === null) {
            return;
        }
        setIsBusy(true);
        try {
            const partial = await agora.selectParams({
                tokenId: XECX_TOKEN_ID,
                tokenType: XECX_TOKEN_TYPE.number,
                tokenProtocol: 'ALP',
                offeredAtoms: unstakeAtoms,
                priceNanoSatsPerAtom: XECX_UNSTAKE_PRICE_NANOSATS_PER_ATOM,
                makerPk: ecashWallet.pk,
                minAcceptedAtoms: unstakeAtoms,
            });
            if (partial.minAcceptedAtoms() > partial.offeredAtoms()) {
                throw new Error('unacceptable offer');
            }
            setUnstakeOffer(partial);
        } catch (err) {
            console.error('Error building unstake offer', err);
            toast.error('Unable to unstake this amount. Try another amount.');
        } finally {
            setIsBusy(false);
        }
    };

    const unstake = async () => {
        if (unstakeOffer === null) {
            return;
        }
        const partial = unstakeOffer;
        setUnstakeOffer(null);
        setIsBusy(true);
        const offeredAtoms = partial.offeredAtoms();
        const askedSats = partial.askedSats(offeredAtoms);
        const analytics = {
            token: 'XECX',
            output: 'xec',
            source: 'stake',
            value_bucket: getFiatValueBucket(
                fiatPrice !== null
                    ? toXec(Number(offeredAtoms)) * fiatPrice
                    : null,
            ),
        };
        try {
            const action = getAgoraPaymentAction({
                type: 'LIST',
                tokenType: XECX_TOKEN_TYPE,
                variant: { type: 'PARTIAL', params: partial },
            });
            action.feePerKb = BigInt(settings.satsPerKb);
            const built = ecashWallet.action(action).build();
            if (
                !(await confirmBiometricBroadcast(
                    settings,
                    'Authorize unstake',
                ))
            ) {
                return;
            }
            trackEvent('redeem_submit', analytics);
            const result = await built.broadcast();
            if (!result.success) {
                throw new Error(
                    `Unstake transaction failed: ${result.errors?.join(', ')}`,
                );
            }
            const offerTxid = result.broadcasted[0];
            const amountLabel = formatTwoDecimals(offeredAtoms, userLocale);
            const instant = isHotWalletCoveredRedeem({
                isXecxRedeem: true,
                isFirmaRedeem: false,
                offeredAtoms,
                askedSats,
                xecxSweeperBalanceSats: sweeperSats,
                maxFirmaRedeemSats: null,
            });
            trackEvent('redeem_listed', {
                ...analytics,
                instant: instant ? 1 : 0,
            });
            if (instant) {
                showInstantRedeemToast({
                    amountLabel,
                    ticker: 'XECX',
                    chronik,
                    offerTxid,
                    verb: 'unstake',
                });
                void createPendingRedeem(offerTxid).then(() =>
                    trackEvent('redeem_success', analytics),
                );
            } else {
                toast.info(
                    `Unstaking ${amountLabel} XECX. Your XEC may take up to 24 hours to arrive.`,
                );
            }
            setUnstakeInput('');
            loadSweeperBalance();
        } catch (err) {
            console.error('Error unstaking XECX', err);
            trackEvent('redeem_failure', analytics);
            toast.error(`${err}`);
        } finally {
            setIsBusy(false);
        }
    };

    // ---- Render ----

    // Rewards accrue on the XECX received (1 XECX = 1 XEC), which may differ
    // from the XEC paid if the offer is not priced exactly 1:1
    const receivedXecx =
        stakeQuote !== null
            ? Number(
                  decimalizeTokenAmount(
                      stakeQuote.acceptedAtoms.toString(),
                      XECX_DECIMALS,
                  ),
              )
            : 0;
    // Only wallets holding at least XECX_DAILY_REWARD_MIN_ATOMS are sure of a
    // reward every day, so smaller positions get no estimate
    const stakedAfterAtoms =
        stakeQuote !== null ? xecxBalanceAtoms + stakeQuote.acceptedAtoms : 0n;
    const earnsDaily = stakedAfterAtoms >= XECX_DAILY_REWARD_MIN_ATOMS;
    const monthlyRewardXec =
        earnsDaily && typeof xecxApy === 'number'
            ? estimateMonthlyRewardXec(receivedXecx, xecxApy)
            : 0;
    const dailyRewardMinLabel = toFormattedXec(
        Number(XECX_DAILY_REWARD_MIN_ATOMS),
        userLocale,
    );

    // Minter offers are not always priced 1:1. Unstaking always pays 1 XEC
    // per XECX, so a premium is a cost the rewards have to make up.
    const quotePremiumBps =
        stakeQuote !== null
            ? getStakePremiumBps(stakeQuote.askedSats, stakeQuote.acceptedAtoms)
            : 0n;
    const bestPremiumBps =
        offers !== null ? getBestStakePremiumBps(offers, walletPkHex) : null;
    const renderPriceNotice = (premiumBps: bigint) => {
        if (premiumBps === 0n) {
            return null;
        }
        const percent = formatPremiumPercent(premiumBps, userLocale);
        if (premiumBps < 0n) {
            return (
                <Info title="Stake price">
                    Staking is priced {percent} below 1:1 right now, so you
                    receive more XECX than the XEC you pay.
                </Info>
            );
        }
        const breakEvenDays = getBreakEvenDays(premiumBps, xecxApy);
        return (
            <Alert noWordBreak title="Stake price">
                Staking is priced {percent} above 1:1 right now. Unstaking
                returns 1 XEC per XECX,{' '}
                {breakEvenDays !== null
                    ? `so it takes about ${breakEvenDays.toLocaleString(
                          userLocale,
                      )} days of rewards to break even.`
                    : 'so you get back less than you paid until rewards make up the difference.'}
            </Alert>
        );
    };
    const renderPriceRow = (premiumBps: bigint) =>
        premiumBps !== 0n && (
            <SummaryRow>
                <span>Price</span>
                <span>
                    1 XECX = {formatStakePrice(premiumBps, userLocale)} XEC
                </span>
            </SummaryRow>
        );
    const belowDailyRewardMin = (
        <Hint title="Daily reward minimum">
            You would hold {formatTwoDecimals(stakedAfterAtoms, userLocale)}{' '}
            XECX. Rewards are paid every day on {dailyRewardMinLabel} XECX or
            more; smaller stakes may not earn every day.
        </Hint>
    );

    return (
        <StakeCtn title="Stake XEC">
            {showStakeConfirm && stakeQuote !== null && (
                <Modal
                    title={`Stake ${formatTwoDecimals(
                        stakeQuote.askedSats,
                        userLocale,
                    )} XEC?`}
                    handleOk={stake}
                    handleCancel={() => setShowStakeConfirm(false)}
                    showCancelButton
                    okText="Confirm"
                >
                    <SummaryRow>
                        <span>You receive</span>
                        <span>
                            {formatTwoDecimals(
                                stakeQuote.acceptedAtoms,
                                userLocale,
                            )}{' '}
                            XECX (staked XEC)
                        </span>
                    </SummaryRow>
                    {renderPriceRow(quotePremiumBps)}
                    {renderPriceNotice(quotePremiumBps)}
                    {earnsDaily ? (
                        <Hint>
                            Rewards are paid daily in XEC. Unstake 1:1 to XEC
                            anytime.
                        </Hint>
                    ) : (
                        belowDailyRewardMin
                    )}
                </Modal>
            )}
            {unstakeOffer !== null && (
                <Modal
                    title={`Unstake ${formatTwoDecimals(
                        unstakeOffer.offeredAtoms(),
                        userLocale,
                    )} XECX?`}
                    handleOk={unstake}
                    handleCancel={() => setUnstakeOffer(null)}
                    showCancelButton
                    okText="Confirm"
                >
                    <SummaryRow>
                        <span>You receive</span>
                        <span>
                            {formatTwoDecimals(
                                unstakeOffer.askedSats(
                                    unstakeOffer.offeredAtoms(),
                                ),
                                userLocale,
                            )}{' '}
                            XEC
                        </span>
                    </SummaryRow>
                    {unstakeAtoms !== null &&
                        unstakeOffer.offeredAtoms() !== unstakeAtoms && (
                            <Hint>
                                Rounded from{' '}
                                {formatTwoDecimals(unstakeAtoms, userLocale)}{' '}
                                XECX to the nearest amount Agora can list.
                            </Hint>
                        )}
                    {sweeperSats !== null &&
                        unstakeOffer.offeredAtoms() > sweeperSats && (
                            <Alert noWordBreak>
                                More than can be unstaked instantly right now.
                                Your XEC may take up to 24 hours to arrive.
                            </Alert>
                        )}
                </Modal>
            )}

            <StakeHero xecxApy={xecxApy} userLocale={userLocale} />

            <PositionRow>
                <PositionCol title="Your stake">
                    <label>Staked</label>
                    <div>
                        {formatTwoDecimals(xecxBalanceAtoms, userLocale)} XEC
                    </div>
                </PositionCol>
                <PositionCol $alignRight title="Available to stake">
                    <label>Available</label>
                    <div>
                        {toFormattedXec(Number(balanceSats), userLocale)} XEC
                    </div>
                </PositionCol>
            </PositionRow>

            <ModeSwitch role="group" aria-label="Stake or unstake">
                <ModeBtn
                    type="button"
                    $active={mode === 'stake'}
                    aria-pressed={mode === 'stake'}
                    onClick={() => setMode('stake')}
                >
                    Stake
                </ModeBtn>
                <ModeBtn
                    type="button"
                    $active={mode === 'unstake'}
                    aria-pressed={mode === 'unstake'}
                    onClick={() => setMode('unstake')}
                >
                    Unstake
                </ModeBtn>
            </ModeSwitch>

            {mode === 'stake' ? (
                <StakeForm>
                    {offersError && (
                        <Alert>
                            Unable to load staking offers. Try again later.
                        </Alert>
                    )}
                    {offers === null ? (
                        <InlineLoader />
                    ) : offers.length === 0 && !offersError ? (
                        <Info>
                            No staking offers are available right now. Check
                            back soon.
                        </Info>
                    ) : (
                        <>
                            <SendTokenInput
                                name="stakeAmount"
                                label="Amount to stake (XEC)"
                                placeholder="Amount"
                                value={stakeInput}
                                error={stakeError}
                                handleInput={e => setStakeInput(e.target.value)}
                                handleOnMax={onMaxStake}
                                userLocale={userLocale}
                                maxDecimals={XECX_DECIMALS}
                                enableAmountKeypad
                            />
                            {stakeQuote !== null ? (
                                <>
                                    <SummaryRow>
                                        <span>You receive</span>
                                        <span>
                                            {formatTwoDecimals(
                                                stakeQuote.acceptedAtoms,
                                                userLocale,
                                            )}{' '}
                                            XECX
                                        </span>
                                    </SummaryRow>
                                    {renderPriceRow(quotePremiumBps)}
                                    {renderPriceNotice(quotePremiumBps)}
                                    {!earnsDaily && belowDailyRewardMin}
                                    {monthlyRewardXec > 0 && (
                                        <SummaryRow>
                                            <span>Estimated rewards</span>
                                            <span>
                                                ≈{' '}
                                                {toFormattedXec(
                                                    Math.round(
                                                        monthlyRewardXec * 100,
                                                    ),
                                                    userLocale,
                                                )}{' '}
                                                XEC / month
                                            </span>
                                        </SummaryRow>
                                    )}
                                </>
                            ) : (
                                <>
                                    {bestPremiumBps !== null &&
                                        renderPriceNotice(bestPremiumBps)}
                                    {minStakeSats !== null &&
                                        maxStakeSats !== null && (
                                            <Hint>
                                                Stake{' '}
                                                {formatTwoDecimals(
                                                    minStakeSats,
                                                    userLocale,
                                                )}{' '}
                                                to{' '}
                                                {formatTwoDecimals(
                                                    maxStakeSats,
                                                    userLocale,
                                                )}{' '}
                                                XEC at a time. Hold{' '}
                                                {dailyRewardMinLabel} XECX or
                                                more to earn rewards every day.
                                            </Hint>
                                        )}
                                </>
                            )}
                            <PrimaryButton
                                disabled={stakeQuote === null || isBusy}
                                onClick={() => setShowStakeConfirm(true)}
                            >
                                {isBusy ? (
                                    <InlineLoader />
                                ) : stakeQuote !== null ? (
                                    `Stake ${formatTwoDecimals(
                                        stakeQuote.askedSats,
                                        userLocale,
                                    )} XEC`
                                ) : (
                                    'Stake XEC'
                                )}
                            </PrimaryButton>
                        </>
                    )}
                </StakeForm>
            ) : (
                <StakeForm>
                    {xecxBalanceAtoms === 0n ? (
                        <Info>You have no staked XEC yet.</Info>
                    ) : (
                        <>
                            <PercentageButtonsRow
                                role="group"
                                aria-label="Unstake quantity"
                            >
                                {REDEEM_PERCENT_OPTIONS.map(percent => {
                                    const amount = redeemAmountForPercent(
                                        xecxBalanceNum,
                                        percent,
                                        XECX_DECIMALS,
                                    );
                                    return (
                                        <PercentageButton
                                            key={percent}
                                            type="button"
                                            aria-label={`Unstake ${percent}%`}
                                            disabled={amount === null}
                                            onClick={() =>
                                                amount !== null &&
                                                setUnstakeInput(
                                                    // Same formatting as Max:
                                                    // the locale's separator,
                                                    // digits the parser reads
                                                    formatAmountFromWire(
                                                        amount,
                                                        userLocale,
                                                        XECX_DECIMALS,
                                                    ),
                                                )
                                            }
                                        >
                                            {percent}%
                                        </PercentageButton>
                                    );
                                })}
                                <PercentageButton
                                    type="button"
                                    aria-label="Unstake max"
                                    onClick={() =>
                                        setUnstakeInput(
                                            toInputValue(
                                                xecxBalanceAtoms,
                                                userLocale,
                                            ),
                                        )
                                    }
                                >
                                    Max
                                </PercentageButton>
                            </PercentageButtonsRow>
                            <SendTokenInput
                                name="unstakeAmount"
                                label="Amount to unstake (XECX)"
                                placeholder="Amount"
                                value={unstakeInput}
                                error={unstakeError}
                                handleInput={e =>
                                    setUnstakeInput(e.target.value)
                                }
                                handleOnClear={() => setUnstakeInput('')}
                                userLocale={userLocale}
                                maxDecimals={XECX_DECIMALS}
                                enableAmountKeypad
                            />
                            {canUnstake && unstakeAtoms !== null && (
                                <SummaryRow>
                                    <span>You receive</span>
                                    <span>
                                        {formatTwoDecimals(
                                            unstakeAtoms,
                                            userLocale,
                                        )}{' '}
                                        XEC
                                    </span>
                                </SummaryRow>
                            )}
                            {sweeperSats !== null && (
                                <Hint title="Instant unstake capacity">
                                    {canUnstake &&
                                    unstakeAtoms !== null &&
                                    unstakeAtoms > sweeperSats
                                        ? `Only ${toFormattedXec(
                                              Number(sweeperSats),
                                              userLocale,
                                          )} XEC can be unstaked instantly right now. Larger amounts may take up to 24 hours.`
                                        : `Up to ${toFormattedXec(
                                              Number(sweeperSats),
                                              userLocale,
                                          )} XEC can be unstaked instantly right now.`}
                                </Hint>
                            )}
                            <PrimaryButton
                                disabled={!canUnstake || isBusy}
                                onClick={previewUnstake}
                            >
                                {isBusy ? <InlineLoader /> : 'Unstake to XEC'}
                            </PrimaryButton>
                            <Hint>
                                Prefer USD?{' '}
                                <Link to={`/token/${XECX_TOKEN_ID}`}>
                                    Unstake to FIRMA on the XECX page
                                </Link>
                            </Hint>
                        </>
                    )}
                </StakeForm>
            )}

            <FooterLinks>
                <Link to={`/token/${XECX_TOKEN_ID}`}>
                    Advanced: XECX order book
                </Link>
                <a
                    href="https://stakedxec.com"
                    target="_blank"
                    rel="noopener noreferrer"
                >
                    How XECX works
                </a>
            </FooterLinks>
        </StakeCtn>
    );
};

const Stake: React.FC = () => {
    const contextValue = useContext(WalletContext);
    if (!isWalletContextLoaded(contextValue)) {
        return null;
    }
    const { agora, chronik, ecashWallet, cashtabState, fiatPrice, xecxApy } =
        contextValue;
    if (!ecashWallet || !cashtabState.tokens) {
        return null;
    }
    return (
        <StakeScreen
            agora={agora}
            chronik={chronik}
            ecashWallet={ecashWallet}
            settings={cashtabState.settings}
            fiatPrice={fiatPrice}
            xecxApy={xecxApy}
            xecxBalance={cashtabState.tokens.get(XECX_TOKEN_ID)}
        />
    );
};

export default Stake;
