// Copyright (c) 2024 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import {
    ChronikClient,
    PluginEndpoint,
    PluginEntry,
    Token,
    TxHistoryPage,
    Utxo,
    WsEndpoint,
} from 'chronik-client';
import {
    ALP_TOKEN_TYPE_STANDARD,
    alpSend,
    Bytes,
    DEFAULT_DUST_SATS,
    DEFAULT_FEE_SATS_PER_KB,
    EccDummy,
    emppScript,
    fromHex,
    Op,
    OP_0,
    OutPoint,
    readTxOutput,
    Script,
    shaRmd160,
    Signatory,
    slpSend,
    strToBytes,
    toHex,
    Tx,
    TxBuilder,
    TxBuilderInput,
    TxBuilderOutput,
    TxInput,
    TxOutput,
    ALL_BIP143,
    type TokenType as EcashTokenType,
} from 'ecash-lib';
import { BuiltAction, Wallet, WalletUtxo } from 'ecash-wallet';

import { AgoraBroadcastParams, toBroadcastConfig } from './broadcast';
import {
    getAgoraPartialAcceptFuelInputs,
    getAgoraOneshotAcceptFuelInputs,
    getAgoraCancelFuelInputs,
} from './inputs';
import {
    AgoraOneshot,
    AgoraOneshotCancelSignatory,
    AgoraOneshotSignatory,
} from './oneshot.js';
import {
    assertSafeOneshotNftEnforcedOutputs,
    isSafeOneshotNftEnforcedOutputs,
} from './oneshotValidate.js';
import {
    AgoraPartial,
    AgoraPartialCancelSignatory,
    AgoraPartialParams,
    AgoraPartialSignatory,
} from './partial.js';
import { reconcileWalletUtxosAfterBroadcasts } from './walletUtxoReconcile.js';

const TOKEN_ID_PREFIX = toHex(strToBytes('T'));
const PUBKEY_PREFIX = toHex(strToBytes('P'));
const FUNGIBLE_TOKEN_ID_PREFIX = toHex(strToBytes('F'));
const GROUP_TOKEN_ID_PREFIX = toHex(strToBytes('G'));
const PLUGIN_NAME = 'agora';
/** Largest positive integer Script arithmetic can evaluate (sign bit unused). */
const MAX_SCRIPT_INT = (1n << 63n) - 1n;
/** A redeem script is one script element, which cannot exceed 520 bytes. */
const MAX_REDEEM_SCRIPT_BYTES = 520;

const ONESHOT_HEX = toHex(strToBytes(AgoraOneshot.COVENANT_VARIANT));
const PARTIAL_HEX = toHex(strToBytes(AgoraPartial.COVENANT_VARIANT));

const PLUGIN_GROUPS_MAX_PAGE_SIZE = 50;

/** Offer variant, determines the Script used to enforce the offer */
export type AgoraOfferVariant =
    | {
          type: 'ONESHOT';
          params: AgoraOneshot;
      }
    | {
          type: 'PARTIAL';
          params: AgoraPartial;
      };

/** Status of the offer, i.e. if it open/taken/canceled */
export type AgoraOfferStatus = 'OPEN' | 'TAKEN' | 'CANCELED';

/** If an offer is TAKEN */
export interface TakenInfo {
    /** satoshis paid in taking an offer */
    sats: bigint;
    /**
     * amount of token purchased in atoms aka base tokens
     */
    atoms: bigint;
    /** taker outputScript as a hex string*/
    takerScriptHex: string;
}

/**
 * Individual token offer on the Agora, i.e. one UTXO offering tokens.
 *
 * It can be used to accept or cancel the offer.
 */
export class AgoraOffer {
    public variant: AgoraOfferVariant;
    public outpoint: OutPoint;
    public txBuilderInput: TxInput;
    public token: Token;
    public status: AgoraOfferStatus;
    public takenInfo?: TakenInfo;
    /**
     * Populated only when the on-chain UTXO matches the pre-5.0 legacy P2SH.
     * Used strictly for canceling/relisting existing legacy offers; never for
     * accepting or creating offers.
     */
    public legacyCancelRedeemScript?: Script;

    public constructor(params: {
        variant: AgoraOfferVariant;
        outpoint: OutPoint;
        txBuilderInput: TxInput;
        token: Token;
        status: AgoraOfferStatus;
        takenInfo?: TakenInfo;
        legacyCancelRedeemScript?: Script;
    }) {
        this.variant = params.variant;
        this.outpoint = params.outpoint;
        this.txBuilderInput = params.txBuilderInput;
        this.token = params.token;
        this.status = params.status;
        if (typeof this.takenInfo !== 'undefined') {
            this.takenInfo = params.takenInfo;
        }
        if (params.legacyCancelRedeemScript !== undefined) {
            this.legacyCancelRedeemScript = params.legacyCancelRedeemScript;
        }
    }

    /**
     * Build and broadcast an acceptTx, effectively taking this offer.
     *
     * Agora offers are UTXOs on the blockchain that can be accepted by anyone
     * sending sufficient satoshis to a required output.
     *
     * `fuelInputs` has to provide enough sats for this offer to cover ask + tx fee.
     * */
    public acceptTx(params: {
        /**
         * Arbitrary secret key to sign the accept tx with. Recommended to set
         * this to a random key. Must be paired with covenantSk.
         **/
        covenantSk: Uint8Array;
        /**
         * Arbitrary public key to sign the accept tx with, must be paired with
         * covenantSk.
         **/
        covenantPk: Uint8Array;
        /**
         * Inputs fueling this tx to cover tx fee and asked sats for the
         * enforced outputs. Must have signatory and input.signData set
         * correctly. If it is set incorrectly, may fail silently and build an
         * invalid tx, failing at broadcast.
         *
         * The free sats of these inputs must be at least askedSats + acceptFeeSats.
         **/
        fuelInputs: TxBuilderInput[];
        /** Script to send the tokens and the leftover sats (if any) to. */
        recipientScript: Script;
        /** For partial offers: Number of accepted atoms (base tokens) */
        acceptedAtoms?: bigint;
        /** Dust amount to use for the token output. */
        dustSats?: bigint;
        /** Fee per kB to use when building the tx. */
        feePerKb?: bigint;
        /** Allow accepting an offer such that the remaining quantity is unacceptable */
        allowUnspendable?: boolean;
    }): Tx {
        const dustSats = params.dustSats ?? DEFAULT_DUST_SATS;
        const feePerKb = params.feePerKb ?? DEFAULT_FEE_SATS_PER_KB;
        const allowUnspendable = params.allowUnspendable ?? false;
        const txBuild = this._acceptTxBuilder({
            covenantSk: params.covenantSk,
            covenantPk: params.covenantPk,
            fuelInputs: params.fuelInputs,
            extraOutputs: [
                {
                    sats: dustSats,
                    script: params.recipientScript,
                },
                params.recipientScript,
            ],
            acceptedAtoms: params.acceptedAtoms,
            allowUnspendable,
        });
        return txBuild.sign({ feePerKb, dustSats });
    }

    /**
     * Build and broadcast a tx that accepts an agora offer
     * according to user-provided params, to a user-provided
     * ecash-wallet Wallet
     *
     * NB there is no option to "only build" by passing a Wallet, but this can be
     * accomplished using the acceptTx method above
     */
    public async take(
        /**
         * NB these params are identical to the params required for acceptTx method above,
         * except
         *
         * 1) We require a Wallet
         * 2) We get fuelInputs from the provided wallet instead of accepting them
         *    as a param
         */
        params: {
            /**
             * An initialized Wallet from ecash-wallet
             * This is the wallet that will take the offer
             */
            wallet: Wallet;
            /**
             * Arbitrary secret key to sign the accept tx with. Recommended to set
             * this to a random key. Must be paired with covenantSk.
             */
            covenantSk: Uint8Array;
            /**
             * Arbitrary public key to sign the accept tx with, must be paired with
             * covenantSk.
             */
            covenantPk: Uint8Array;
            /** For partial offers: Number of accepted atoms (base tokens) */
            acceptedAtoms?: bigint;
            /** Dust amount to use for the token output. */
            dustSats?: bigint;
            /** Fee per kB to use when building the tx. */
            feePerKb?: bigint;
            /** Allow accepting an offer such that the remaining quantity is unacceptable */
            allowUnspendable?: boolean;
        } & AgoraBroadcastParams,
    ): Promise<
        | {
              success: boolean;
              broadcasted: string[];
              unbroadcasted: string[];
              errors: string[];
          }
        | {
              success: boolean;
              broadcasted: string[];
              unbroadcasted?: undefined;
              errors?: undefined;
          }
    > {
        // Use default params for unspecified
        const dustSats = params.dustSats ?? DEFAULT_DUST_SATS;
        const feePerKb = params.feePerKb ?? DEFAULT_FEE_SATS_PER_KB;
        const allowUnspendable = params.allowUnspendable ?? false;

        const wallet = params.wallet;

        // Get fuel inputs
        const walletUtxos = wallet.spendableSatsOnlyUtxos();
        let fuelUtxos: WalletUtxo[];
        if (this.variant.type === 'ONESHOT') {
            fuelUtxos = getAgoraOneshotAcceptFuelInputs(
                this,
                walletUtxos,
                params.feePerKb,
            );
        } else if (typeof params.acceptedAtoms === 'bigint') {
            fuelUtxos = getAgoraPartialAcceptFuelInputs(
                this,
                walletUtxos,
                params.acceptedAtoms,
                params.feePerKb,
            );
        } else {
            throw new Error(
                'Must provide acceptedAtoms to accept a partial offer',
            );
        }

        // Sign inputs using Wallet
        // NB the take() method only supports ALL_BIP143 sighash type (for now),
        // i.e. "normal" eCash txs and not postage
        const finalizedInputs = fuelUtxos.map(utxo =>
            wallet.p2pkhUtxoToBuilderInput(utxo, ALL_BIP143),
        );

        // Build the tx using available ecash-agora method
        const txBuild = this._acceptTxBuilder({
            covenantSk: params.covenantSk,
            covenantPk: params.covenantPk,
            fuelInputs: finalizedInputs,
            extraOutputs: [
                {
                    sats: dustSats,
                    script: params.wallet.script,
                },
                params.wallet.script,
            ],
            acceptedAtoms: params.acceptedAtoms,
            allowUnspendable,
        });
        const signedTx = txBuild.sign({ feePerKb, dustSats });

        // Broadcast using Wallet, and match the return type of ecash-wallet broadcasts
        const builtAction = new BuiltAction(wallet, [signedTx], feePerKb);
        const broadcastResult = await builtAction.broadcast(
            toBroadcastConfig(params),
        );

        // Keep wallet in-memory utxo set in sync with this successful spend
        if (
            broadcastResult.success &&
            typeof broadcastResult.broadcasted[0] !== 'undefined'
        ) {
            const takerAtoms =
                this.variant.type === 'ONESHOT'
                    ? this.token.atoms
                    : params.acceptedAtoms;
            if (typeof takerAtoms === 'undefined') {
                throw new Error(
                    'Must provide acceptedAtoms to accept a partial offer',
                );
            }
            const takerTokenOutIdx =
                this.variant.type === 'ONESHOT'
                    ? this.variant.params.enforcedOutputs.length
                    : this.token.atoms > takerAtoms
                      ? 3
                      : 2;

            reconcileWalletUtxosAfterBroadcasts(
                wallet,
                [signedTx],
                broadcastResult.broadcasted,
                [
                    {
                        txIndex: 0,
                        outIdx: takerTokenOutIdx,
                        tokenId: this.token.tokenId,
                        atoms: takerAtoms,
                        tokenType: this.token.tokenType as EcashTokenType,
                    },
                ],
            );
        }
        return broadcastResult;
    }

    /**
     * How many extra satoshis are required to fuel this offer so it can be
     * broadcast on the network, excluding the asked sats.
     * This should be displayed to the user as network fee.
     * The total required input amount is askedSats + acceptFeeSats.
     **/
    public acceptFeeSats(params: {
        /** Script to send the tokens and the leftover sats (if any) to. */
        recipientScript: Script;
        /** Extra inputs */
        extraInputs?: TxBuilderInput[];
        /** Fee per kB to use when building the tx. */
        feePerKb?: bigint;
        acceptedAtoms?: bigint;
    }): bigint {
        const feePerKb = params.feePerKb ?? DEFAULT_FEE_SATS_PER_KB;
        const txBuild = this._acceptTxBuilder({
            covenantSk: new Uint8Array(32),
            covenantPk: new Uint8Array(33),
            fuelInputs: params.extraInputs ?? [],
            extraOutputs: [
                {
                    sats: 0n,
                    script: params.recipientScript,
                },
            ],
            acceptedAtoms: params.acceptedAtoms,
            /** We do not need to validate for this condition when we get the fee */
            allowUnspendable: true,
        });
        const measureTx = txBuild.sign({ ecc: new EccDummy() });
        return BigInt(
            Math.ceil((measureTx.serSize() * Number(feePerKb)) / 1000),
        );
    }

    private _acceptTxBuilder(params: {
        covenantSk: Uint8Array;
        covenantPk: Uint8Array;
        fuelInputs: TxBuilderInput[];
        extraOutputs: TxBuilderOutput[];
        acceptedAtoms?: bigint;
        allowUnspendable?: boolean;
    }): TxBuilder {
        if (this.legacyCancelRedeemScript !== undefined) {
            throw new Error(
                'Cannot accept legacy pre-5.0 Agora offer; maker must cancel and relist',
            );
        }
        switch (this.variant.type) {
            case 'ONESHOT':
                // Refuse accepts that would not assign the offered token to the
                // first taker-appended output (NFT redirection / buyer theft).
                assertSafeOneshotNftEnforcedOutputs(
                    this.variant.params.enforcedOutputs,
                );
                return new TxBuilder({
                    inputs: [
                        ...params.fuelInputs,
                        {
                            input: this.txBuilderInput,
                            signatory: AgoraOneshotSignatory(
                                params.covenantSk,
                                params.covenantPk,
                                this.variant.params.enforcedOutputs.length,
                            ),
                        },
                    ],
                    outputs: [
                        ...this.variant.params.enforcedOutputs,
                        ...params.extraOutputs,
                    ],
                });
            case 'PARTIAL': {
                if (params.acceptedAtoms === undefined) {
                    throw new Error(
                        'Must set acceptedAtoms for partial offers',
                    );
                }
                const txBuild = new TxBuilder();
                const agoraPartial = this.variant.params;
                const truncFactor =
                    1n << BigInt(8 * agoraPartial.numAtomsTruncBytes);
                if (params.acceptedAtoms % truncFactor != 0n) {
                    throw new Error(
                        `Must acceptedAtoms must be a multiple of ${truncFactor}`,
                    );
                }

                if (
                    params.allowUnspendable === false ||
                    typeof params.allowUnspendable === 'undefined'
                ) {
                    // Prevent creation of unacceptable offer
                    agoraPartial.preventUnacceptableRemainder(
                        params.acceptedAtoms,
                    );
                }

                txBuild.inputs.push({
                    input: this.txBuilderInput,
                    signatory: AgoraPartialSignatory(
                        agoraPartial,
                        params.acceptedAtoms / truncFactor,
                        params.covenantSk,
                        params.covenantPk,
                    ),
                });
                txBuild.inputs.push(...params.fuelInputs);
                const sendAtomsArray: bigint[] = [0n];
                const offeredAtoms = this.token.atoms;
                if (offeredAtoms > params.acceptedAtoms) {
                    sendAtomsArray.push(offeredAtoms - params.acceptedAtoms);
                }
                sendAtomsArray.push(params.acceptedAtoms);
                if (agoraPartial.tokenProtocol === 'SLP') {
                    txBuild.outputs.push({
                        sats: 0n,
                        script: slpSend(
                            this.token.tokenId,
                            this.token.tokenType.number,
                            sendAtomsArray,
                        ),
                    });
                } else if (agoraPartial.tokenProtocol === 'ALP') {
                    txBuild.outputs.push({
                        sats: 0n,
                        script: emppScript([
                            agoraPartial.adPushdata(),
                            alpSend(
                                this.token.tokenId,
                                this.token.tokenType.number,
                                sendAtomsArray,
                            ),
                        ]),
                    });
                } else {
                    throw new Error('Not implemented');
                }
                txBuild.outputs.push({
                    sats: agoraPartial.askedSats(params.acceptedAtoms),
                    script: Script.p2pkh(shaRmd160(agoraPartial.makerPk)),
                });
                if (offeredAtoms > params.acceptedAtoms) {
                    const newAgoraPartial = new AgoraPartial({
                        ...agoraPartial,
                        truncAtoms:
                            (offeredAtoms - params.acceptedAtoms) / truncFactor,
                    });
                    txBuild.outputs.push({
                        sats: agoraPartial.dustSats,
                        script: Script.p2sh(
                            shaRmd160(newAgoraPartial.script().bytecode),
                        ),
                    });
                }
                txBuild.outputs.push(...params.extraOutputs);
                txBuild.locktime = agoraPartial.enforcedLockTime;
                return txBuild;
            }
            default:
                throw new Error('Not implemented');
        }
    }

    /**
     * Build a tx canceling the offer.
     *
     * An offer can only be cancelled using the secret key that created it.
     *
     * `fuelInputs` must cover the tx fee, you can calculate it with cancelFeeSats.
     **/
    public cancelTx(params: {
        /**
         * Cancel secret key of the offer, must be paired with the cancelPk of
         * the offer.
         **/
        cancelSk: Uint8Array;
        /**
         * Inputs fueling this tx with sats. Must have signatory and
         * input.signData set correctly. If it is set incorrectly, may fail
         * silently and build an invalid tx, failing at broadcast.
         *
         * The free sats of these inputs must be at least cancelFeeSats.
         **/
        fuelInputs: TxBuilderInput[];
        /** Script to send canceled tokens and the leftover sats (if any) to. */
        recipientScript: Script;
        /** Dust amount to use for the token output. */
        dustSats?: bigint;
        /** Fee per kB to use when building the tx. */
        feePerKb?: bigint;
    }): Tx {
        const dustSats = params.dustSats ?? DEFAULT_DUST_SATS;
        const feePerKb = params.feePerKb ?? DEFAULT_FEE_SATS_PER_KB;
        const txBuild = this._cancelTxBuilder({
            cancelSk: params.cancelSk,
            fuelInputs: params.fuelInputs,
            extraOutputs: [
                {
                    sats: dustSats,
                    script: params.recipientScript,
                },
                params.recipientScript,
            ],
        });
        return txBuild.sign({ feePerKb, dustSats });
    }

    /**
     * Convenience method to cancel an offer using a Wallet
     * The cancel tx is broadcast by the Wallet and canceled
     * tokens / leftover sats are returned to this wallet
     *
     * NB this wallet must have the correct cancelSk to
     * actually cancel the offer, otherwise expect an error
     *
     * NB you can see in the oneshot.test.ts that cancelTx can be used
     * to "relist" an agora oneshot offer; this method will not do this
     *
     * Though we could add a relist() method to also simplify that procedure
     */
    public async cancel(
        params: {
            /**
             * An initialized Wallet from ecash-wallet
             * This is the wallet that will take the offer
             *
             * Note this wallet must have the correct cancelSk
             * for the method to work
             *
             * This is also the wallet that will receive canceled
             * tokens and leftover sats
             */
            wallet: Wallet;
            /** Dust amount to use for the token output. */
            dustSats?: bigint;
            /** Fee per kB to use when building the tx. */
            feePerKb?: bigint;
        } & AgoraBroadcastParams,
    ): Promise<{
        success: boolean;
        broadcasted: string[];
        unbroadcasted?: string[];
        errors?: string[];
    }> {
        const dustSats = params.dustSats ?? DEFAULT_DUST_SATS;
        const feePerKb = params.feePerKb ?? DEFAULT_FEE_SATS_PER_KB;

        // Determine fuel utxos
        const walletUtxos = params.wallet.spendableSatsOnlyUtxos();
        const fuelUtxos = getAgoraCancelFuelInputs(
            this,
            walletUtxos,
            params.feePerKb,
        );

        // Sign inputs using Wallet
        // NB the cancel() method only supports ALL_BIP143 sighash type (for now),
        // i.e. "normal" eCash txs and not postage
        const fuelInputs = fuelUtxos.map(utxo =>
            params.wallet.p2pkhUtxoToBuilderInput(utxo, ALL_BIP143),
        );

        const txBuild = this._cancelTxBuilder({
            cancelSk: params.wallet.sk,
            fuelInputs,
            extraOutputs: [
                {
                    sats: dustSats,
                    script: params.wallet.script,
                },
                params.wallet.script,
            ],
        });
        const signedTx = txBuild.sign({ feePerKb, dustSats });

        // Broadcast using Wallet, and match the return type of ecash-wallet broadcasts
        const builtAction = new BuiltAction(
            params.wallet,
            [signedTx],
            feePerKb,
        );
        const broadcastResult = await builtAction.broadcast(
            toBroadcastConfig(params),
        );
        if (
            broadcastResult.success &&
            typeof broadcastResult.broadcasted[0] !== 'undefined'
        ) {
            reconcileWalletUtxosAfterBroadcasts(
                params.wallet,
                [signedTx],
                broadcastResult.broadcasted,
                [
                    {
                        txIndex: 0,
                        outIdx: 1,
                        tokenId: this.token.tokenId,
                        atoms: this.token.atoms,
                        tokenType: this.token.tokenType as EcashTokenType,
                    },
                ],
            );
        }
        return broadcastResult;
    }

    /**
     * Update an AgoraOffer by changing its price or quantity
     *
     * We use the method name "relist" as this method will cancel the existing AgoraOffer
     * and create a new one. What it is doing is closer to "updating" ... but we do
     * in fact relist and lose this AgoraOffer
     *
     * Under the hood, this is canceling an offer and relisting it in a single tx
     *
     * While this is technically possible to do on SLP, e.g. you can see
     * an example in oneshot.test.ts, for now we only support ALP
     * as it is easier to implement and anticipated to have more use cases
     */
    public async relist(
        params: {
            /**
             * An initialized Wallet from ecash-wallet
             * This is the wallet that will take the offer
             *
             * Note this wallet must have the correct cancelSk
             * for the method to work
             *
             * This is also the wallet that will receive canceled
             * tokens and leftover sats
             */
            wallet: Wallet;
            /**
             * The updated offer to relist
             *
             * After 64-bit ints, we may consider simply accepting updated terms like
             * priceNanoSatsPerAtom and offeredAtoms
             *
             * But for now, we can't assure that the created offer will reasonably reflect
             * user wants, so we accept their already-prepared offer
             */
            updatedPartial: AgoraPartial;
            /** Dust amount to use for the token output. */
            dustSats?: bigint;
            /** Fee per kB to use when building the tx. */
            feePerKb?: bigint;
        } & AgoraBroadcastParams,
    ): Promise<{
        success: boolean;
        broadcasted: string[];
        unbroadcasted?: string[];
        errors?: string[];
    }> {
        if (this.variant.type !== 'PARTIAL') {
            throw new Error('relist() only supports partial offers');
        }
        if (this.variant.params.tokenProtocol !== 'ALP') {
            throw new Error('relist() only supports ALP offers');
        }
        if (params.updatedPartial.tokenProtocol !== 'ALP') {
            throw new Error('The updated offer must be an ALP offer');
        }
        if (this.variant.params.tokenId !== params.updatedPartial.tokenId) {
            throw new Error('The updated offer must be for the same token');
        }
        if (toHex(this.variant.params.makerPk) !== toHex(params.wallet.pk)) {
            // If this offer was not created by this wallet
            // We cannot cancel it
            throw new Error(
                `Cannot relist this offer with this wallet, offer can only be relisted by pk ${toHex(
                    this.variant.params.makerPk,
                )}. This wallet pk is ${toHex(params.wallet.pk)}.`,
            );
        }

        const dustSats = params.dustSats ?? DEFAULT_DUST_SATS;
        const feePerKb = params.feePerKb ?? DEFAULT_FEE_SATS_PER_KB;
        const tokenId = this.variant.params.tokenId;

        // We manually build this tx using wallet params, then we can broadcast it using the wallet
        // Input is canceled offer
        const cancelSignatory = AgoraPartialCancelSignatory(
            // Note we must use the sk that corresponds with cancelPk
            params.wallet.sk,
            this.variant.params.tokenProtocol,
        );

        // Required input to cancel the tx
        const inputs: TxBuilderInput[] = [
            {
                input: this._cancelTxBuilderInput(),
                signatory: cancelSignatory,
            },
        ];

        // Build EMPP script for output
        // Note we may be adjusting price and quantity based on offerToCreate
        // If quantity is being adjusted, we may also need to adjust token inputs
        // and we will definitely need to adjust token outputs

        const prevAtoms = this.token.atoms;
        const newAtoms = params.updatedPartial.offeredAtoms();

        const sendAmountAtomsArr: bigint[] = [];

        if (prevAtoms === newAtoms) {
            // Quantity may match the old offer
            sendAmountAtomsArr.push(prevAtoms);
        } else {
            sendAmountAtomsArr.push(newAtoms);
            if (newAtoms > prevAtoms) {
                // Get non-mintbaton utxos for this tokenId
                const utxosThisToken = params.wallet.utxos.filter(
                    utxo =>
                        utxo.token?.tokenId === this.token.tokenId &&
                        utxo.token?.isMintBaton === false,
                );

                // We already have prevAtoms from the canceled offer as token utxos
                let atomsTheseInputs = prevAtoms;
                let sufficientTokenInputs = false;

                for (const utxo of utxosThisToken) {
                    atomsTheseInputs += utxo!.token!.atoms;
                    inputs.push(params.wallet.p2pkhUtxoToBuilderInput(utxo));

                    if (atomsTheseInputs >= newAtoms) {
                        sufficientTokenInputs = true;
                        break;
                    }
                }

                if (!sufficientTokenInputs) {
                    // We can't afford to list this quantity
                    throw new Error(
                        `Insufficient token utxos to re-list ${newAtoms} atoms of ${tokenId}. ${atomsTheseInputs} atoms available from previous offer and this wallet.`,
                    );
                }

                // Determine change
                const change = atomsTheseInputs - newAtoms;

                // We always have change in this block
                sendAmountAtomsArr.push(change);
            } else {
                // If newAtoms < prevAtoms, we can calculate change right here, no new inputs
                const change = prevAtoms - newAtoms;
                // We always have change in this block
                sendAmountAtomsArr.push(change);
            }
        }

        const agoraScript = params.updatedPartial.script();
        const agoraP2sh = Script.p2sh(shaRmd160(agoraScript.bytecode));

        // Output is same as a listing (listing + alpSend EMPP)
        const outputs: TxBuilderOutput[] = [
            // EMPP script for agora offer and ALP send at index 0
            {
                sats: 0n,
                script: emppScript([
                    params.updatedPartial.adPushdata(),
                    alpSend(
                        tokenId,
                        params.updatedPartial.tokenType,
                        sendAmountAtomsArr,
                    ),
                ]),
            },
            // Agora offer at index 1
            { sats: dustSats, script: agoraP2sh },
        ];

        // Token change if we have it
        if (sendAmountAtomsArr.length > 1) {
            outputs.push({ sats: dustSats, script: params.wallet.script });
        }

        // XEC change for the relisting wallet
        outputs.push(params.wallet.script);

        const relistTokenOuts =
            sendAmountAtomsArr.length > 1
                ? [
                      {
                          txIndex: 0,
                          outIdx: 2,
                          tokenId,
                          atoms: sendAmountAtomsArr[
                              sendAmountAtomsArr.length - 1
                          ],
                          tokenType: ALP_TOKEN_TYPE_STANDARD,
                      },
                  ]
                : [];

        const availableFuelUtxos = params.wallet.spendableSatsOnlyUtxos();

        // Assume we cannot cover the tx with dust cancel utxo and immediately add fuel
        let inputSats = inputs.reduce(
            (acc, input) => acc + input.input.signData!.sats,
            0n,
        );
        const outputSats = outputs.reduce((acc, output) => {
            if ('sats' in output) {
                return acc + output.sats;
            } else {
                return acc;
            }
        }, 0n);
        for (const utxo of availableFuelUtxos) {
            inputs.push(params.wallet.p2pkhUtxoToBuilderInput(utxo));
            inputSats += utxo.sats;

            try {
                const alpRelistTxBuilder = new TxBuilder({
                    inputs: inputs,
                    outputs,
                });

                const alpRelistTx = alpRelistTxBuilder.sign({
                    feePerKb,
                    dustSats,
                });

                const builtAction = new BuiltAction(
                    params.wallet,
                    [alpRelistTx],
                    feePerKb,
                );
                const broadcastResult = await builtAction.broadcast(
                    toBroadcastConfig(params),
                );
                if (
                    broadcastResult.success &&
                    typeof broadcastResult.broadcasted[0] !== 'undefined'
                ) {
                    reconcileWalletUtxosAfterBroadcasts(
                        params.wallet,
                        [alpRelistTx],
                        broadcastResult.broadcasted,
                        relistTokenOuts,
                    );
                }
                return broadcastResult;
            } catch {
                // We need another fuel utxo
            }
        }
        // We do not have enough fuel utxos
        throw new Error(
            `Insufficient fuel: cannot cover outputs (${outputSats}) + fee with available fuel UTXOs (${inputSats} total sats)`,
        );
    }

    /**
     * How many extra satoshis are required to fuel cancelling this offer,
     * so the cancel tx can be broadcast on the network, excluding the asked
     * sats and a dust amount to receive the tokens.
     *
     * extraInputs can be used to add an ad input so we have the correct
     * estimate in case of a cancel + reoffer.
     *
     * This should be displayed to the user as cancellation network fee.
     * The total required sats input amount is returned by this function.
     **/
    public cancelFeeSats(params: {
        /** Script to send the tokens and the leftover sats (if any) to. */
        recipientScript: Script;
        /** Extra inputs */
        extraInputs?: TxBuilderInput[];
        /** Fee per kB to use when building the tx. */
        feePerKb?: bigint;
    }): bigint {
        const feePerKb = params.feePerKb ?? DEFAULT_FEE_SATS_PER_KB;
        const txBuild = this._cancelTxBuilder({
            cancelSk: new Uint8Array(32),
            fuelInputs: params.extraInputs ?? [],
            extraOutputs: [
                {
                    sats: 0n,
                    script: params.recipientScript,
                },
            ],
        });
        const measureTx = txBuild.sign({ ecc: new EccDummy() });
        return BigInt(
            Math.ceil((measureTx.serSize() * Number(feePerKb)) / 1000),
        );
    }

    private _cancelTxBuilder(params: {
        cancelSk: Uint8Array;
        fuelInputs: TxBuilderInput[];
        extraOutputs: TxBuilderOutput[];
    }) {
        let signatory: Signatory;
        let tokenProtocol: 'SLP' | 'ALP';
        switch (this.variant.type) {
            case 'ONESHOT':
                signatory = AgoraOneshotCancelSignatory(params.cancelSk);
                tokenProtocol = 'SLP';
                break;
            case 'PARTIAL':
                tokenProtocol = this.variant.params.tokenProtocol;
                signatory = AgoraPartialCancelSignatory(
                    params.cancelSk,
                    tokenProtocol,
                );
                break;
            default:
                throw new Error('Not implemented');
        }
        const outputs: TxBuilderOutput[] = [];
        switch (tokenProtocol) {
            case 'SLP':
                outputs.push({
                    sats: 0n,
                    script: slpSend(
                        this.token.tokenId,
                        this.token.tokenType.number,
                        [this.token.atoms],
                    ),
                });
                break;
            case 'ALP':
                outputs.push({
                    sats: 0n,
                    script: emppScript([
                        alpSend(
                            this.token.tokenId,
                            this.token.tokenType.number,
                            [this.token.atoms],
                        ),
                    ]),
                });
                break;
        }
        outputs.push(...params.extraOutputs);
        return new TxBuilder({
            inputs: [
                ...params.fuelInputs,
                {
                    input: this._cancelTxBuilderInput(),
                    signatory,
                },
            ],
            outputs,
        });
    }

    private _cancelTxBuilderInput(): TxInput {
        if (this.legacyCancelRedeemScript === undefined) {
            return this.txBuilderInput;
        }
        return {
            ...this.txBuilderInput,
            signData: {
                ...this.txBuilderInput.signData!,
                redeemScript: this.legacyCancelRedeemScript,
            },
        };
    }

    /**
     * How many satoshis are asked to accept this offer, excluding tx fees.
     * This is what should be displayed to the user as the price.
     **/
    public askedSats(acceptedAtoms?: bigint): bigint {
        switch (this.variant.type) {
            case 'ONESHOT':
                return this.variant.params.askedSats();
            case 'PARTIAL':
                if (acceptedAtoms === undefined) {
                    throw new Error(
                        'Must provide acceptedAtoms for PARTIAL offers',
                    );
                }
                return this.variant.params.askedSats(acceptedAtoms);
            default:
                throw new Error('Not implemented');
        }
    }
}

/** Which txs to query (confirmed, unconfirmed, reverse history) */
export type TxHistoryTable = 'CONFIRMED' | 'UNCONFIRMED' | 'HISTORY';

export type AgoraQueryParamVariants =
    | {
          type: 'TOKEN_ID';
          tokenId: string;
      }
    | {
          type: 'GROUP_TOKEN_ID';
          groupTokenId: string;
      }
    | {
          type: 'PUBKEY';
          pubkeyHex: string;
      };

/** Params which Agora txs to query */
export type AgoraHistoryParams = AgoraQueryParamVariants & {
    table: TxHistoryTable;
    page?: number;
    pageSize?: number;
};

/** Queried offers from the history */
export interface AgoraHistoryResult {
    offers: AgoraOffer[];
    numTxs: number;
    numPages: number;
}

/**
 * Enables access to Agora, via Chronik instances that have the "agora" plugin
 * loaded.
 *
 * See agora.py.
 **/
export class Agora {
    private chronik: ChronikClient;
    private plugin: PluginEndpoint;
    private dustSats: bigint;

    /**
     * Create an Agora instance. The provided Chronik instance must have the
     * "agora" plugin loaded.
     **/
    public constructor(chronik: ChronikClient, dustSats?: bigint) {
        this.chronik = chronik;
        this.plugin = chronik.plugin(PLUGIN_NAME);
        this.dustSats = dustSats ?? DEFAULT_DUST_SATS;
    }

    /**
     * Query all the token IDs, fungible and non-fungible ones, that have active
     * Agora offers.
     **/
    public async allOfferedTokenIds(): Promise<string[]> {
        return await this._allTokenIdsByPrefix(TOKEN_ID_PREFIX);
    }

    /** Query all fungible token IDs that have active Agora offers. */
    public async offeredFungibleTokenIds(): Promise<string[]> {
        return await this._allTokenIdsByPrefix(FUNGIBLE_TOKEN_ID_PREFIX);
    }

    /**
     * Query all token IDs of groups of non-fungible tokens that have active
     * Agora offers.
     **/
    public async offeredGroupTokenIds(): Promise<string[]> {
        return await this._allTokenIdsByPrefix(GROUP_TOKEN_ID_PREFIX);
    }

    /** Query all active offers by token ID. */
    public async activeOffersByTokenId(tokenId: string): Promise<AgoraOffer[]> {
        return await this._activeOffersByGroup(TOKEN_ID_PREFIX + tokenId);
    }

    /** Query all active offers by group token ID. */
    public async activeOffersByGroupTokenId(
        groupTokenId: string,
    ): Promise<AgoraOffer[]> {
        return await this._activeOffersByGroup(
            GROUP_TOKEN_ID_PREFIX + groupTokenId,
        );
    }

    /** Query all active offers with the given cancel pubkey. */
    public async activeOffersByPubKey(
        pubkeyHex: string,
    ): Promise<AgoraOffer[]> {
        return await this._activeOffersByGroup(PUBKEY_PREFIX + pubkeyHex);
    }

    /**
     * Query historic offers (paginated)
     *
     * These are basically the "candlesticks" of a specific token (and also the
     * cancelled offers, but those would have to be ignored).
     * Offers can also be queried by pubkey, giving a history of user's offers.
     **/
    public async historicOffers(
        params: AgoraHistoryParams,
    ): Promise<AgoraHistoryResult> {
        const groupHex = this._groupHex(params);
        // Only token-id groups ("T" + token id) must match the offered
        // token. Pubkey and NFT group queries keep child token ids.
        const queriedTokenId = groupHex.startsWith(TOKEN_ID_PREFIX)
            ? groupHex.substring(TOKEN_ID_PREFIX.length)
            : undefined;
        let result: TxHistoryPage;
        switch (params.table) {
            case 'CONFIRMED':
                result = await this.plugin.confirmedTxs(
                    groupHex,
                    params.page,
                    params.pageSize,
                );
                break;
            case 'UNCONFIRMED':
                result = await this.plugin.unconfirmedTxs(groupHex);
                break;
            case 'HISTORY':
                result = await this.plugin.history(
                    groupHex,
                    params.page,
                    params.pageSize,
                );
                break;
            default:
                throw new Error('Unsupported table');
        }
        const offers = result.txs.flatMap(tx => {
            return tx.inputs.flatMap(input => {
                if (
                    input.plugins === undefined ||
                    input.plugins[PLUGIN_NAME] === undefined
                ) {
                    return [];
                }
                const ops = scriptOps(new Script(fromHex(input.inputScript)));
                // isCanceled is always the last pushop (before redeemScript)
                const opIsCanceled = ops[ops.length - 2];
                const isCanceled = opIsCanceled === OP_0;
                // If isCanceled, then offer.token.atoms is the canceled amount
                let takenInfo: undefined | TakenInfo;
                if (!isCanceled) {
                    // If this tx is not canceling an agora offer
                    if (
                        typeof tx.outputs[1]?.plugins !== 'undefined' &&
                        'agora' in tx.outputs[1].plugins
                    ) {
                        // If this tx creates a new agora offer at index 1 of outputs
                        // then it is NOT creating the "change" offer from a partial accept
                        // It is creating a new offer and just happens to have a spent agora utxo
                        // from a full accept in its inputs

                        // So, we do not parse in historicOffers; we parse this offer in the tx that
                        // accepts or cancels it

                        // If this is an offer tx with a TAKEN inputScript
                        // but it was not created by a buy or cancel
                        //
                        // We can get an offer with a buy or cancel as an input even tho
                        // that particular input does not mean this tx is the buy or cancel
                        // just the way utxos have worked out
                        // Examples
                        // a156d668965294aee6d8ebbe2b7b6e2c574bdf006b19842b3836b4e580825aca
                        // ec73d56ba0b5acf9f3023124a227a19e0794c2da6e4860fb76181b2737e62c61
                        // fbd288aad796753c672c9bbce9badbf02ff62f12f023163bbc034608b249d21a

                        // Do not include this in historicOffers, we will pick it up by its buy or cancel
                        return [];
                    }
                    // If this is TAKEN, provide useful parsed info from the tx
                    // The taken qty is the token amount in the outputs that is not rolled into another agora offer
                    // i.e. the token amount that goes to a p2pkh address
                    // The price paid is the XEC that goes to the offer creator

                    // In practice, we can get these amounts by following the rules below
                    // Note we may see AgoraOffer change in the future and need to update this parsing

                    // ONESHOT accepts can have only OP_RETURN + maker payment
                    // (no outputs[2]). Skip takenInfo rather than throw.
                    try {
                        const makerOutput = tx.outputs[1];
                        const maybeTakerOrChange = tx.outputs[2];
                        if (
                            makerOutput !== undefined &&
                            maybeTakerOrChange !== undefined
                        ) {
                            // The purchase price is satoshis that go to the offer creator
                            // Index 1 output
                            const sats = makerOutput.sats;

                            // The taker receives the purchased tokens at index 2
                            // for a full accept, or index 3 when index 2 is the
                            // leftover agora offer from a partial accept.
                            // Do not infer this from a P2PKH prefix: a full
                            // accept can pay any recipientScript, including P2SH.
                            const isPartialChange =
                                typeof maybeTakerOrChange.plugins !==
                                    'undefined' &&
                                'agora' in maybeTakerOrChange.plugins;
                            const takerBuyIndex = isPartialChange ? 3 : 2;

                            const takerOutput = tx.outputs[takerBuyIndex];
                            if (takerOutput !== undefined) {
                                const takerScriptHex = takerOutput.outputScript;
                                const atoms = takerOutput.token?.atoms;
                                if (typeof atoms === 'bigint') {
                                    // Should always be true but we may have different kinds of agora
                                    // offers in the future
                                    // So, we only set if we have the info we expect
                                    takenInfo = {
                                        sats,
                                        atoms,
                                        takerScriptHex,
                                    };
                                }
                            }
                        }
                    } catch {
                        // Leave takenInfo undefined; still try _parseOfferUtxo.
                    }
                }
                delete input.token?.entryIdx; // UTXO token has no entryIdx
                let offer: AgoraOffer | undefined;
                try {
                    offer = this._parseOfferUtxo(
                        {
                            outpoint: input.prevOut,
                            blockHeight: tx.block?.height ?? -1,
                            isCoinbase: tx.isCoinbase,
                            sats: input.sats,
                            script: input.outputScript!,
                            isFinal: false,
                            plugins: input.plugins,
                            token: input.token,
                        },
                        isCanceled ? 'CANCELED' : 'TAKEN',
                    );
                } catch {
                    // Same guard as _activeOffersByGroup: one unreadable
                    // spent covenant must not reject the whole history page.
                    return [];
                }
                if (offer === undefined) {
                    return [];
                }
                if (
                    queriedTokenId !== undefined &&
                    offer.token.tokenId !== queriedTokenId
                ) {
                    return [];
                }
                if (typeof takenInfo !== 'undefined') {
                    // Add takenInfo for taken offers
                    offer.takenInfo = takenInfo;
                }
                return [offer];
            });
        });
        return {
            offers,
            numTxs: result.numTxs,
            numPages: result.numPages,
        };
    }

    /** Subscribe to updates from the websocket for some params */
    public subscribeWs(ws: WsEndpoint, params: AgoraQueryParamVariants) {
        const groupHex = this._groupHex(params);
        ws.subscribeToPlugin(PLUGIN_NAME, groupHex);
    }

    /** Unsubscribe from updates from the websocket for some params */
    public unsubscribeWs(ws: WsEndpoint, params: AgoraQueryParamVariants) {
        const groupHex = this._groupHex(params);
        ws.unsubscribeFromPlugin(PLUGIN_NAME, groupHex);
    }

    /**
     * Build a safe AgoraPartial for the given parameters.
     *
     * This looks at the blockchain to avoid creating an identical offer, by
     * tweaking the enforcedLockTime.
     */
    public async selectParams(
        params: Omit<AgoraPartialParams, 'enforcedLockTime'> | AgoraPartial,
        scriptIntegerBits: bigint = 64n,
    ): Promise<AgoraPartial> {
        // Assumes MTP is not more than 14 days in the past
        const maxLockTime = new Date().getTime() / 1000 - 14 * 24 * 3600;
        const minLockTime = 500000000;

        // The probability of requiring a re-roll is only ~10^-9, but that's
        // still high enough so we have to do it.
        // If someone were to create 1000 identical offers, the probability of
        // picking two conflicting locktimes would be 0.04%, and for 10000 it's
        // even 4%, so we definitely have to check for duplicates.
        // See https://www.bdayprob.com/, where D = 1200000000 and N = 1000
        // (or 10000), and solve for P(D,N).

        for (;;) {
            const enforcedLockTime =
                Math.floor(Math.random() * (maxLockTime - minLockTime)) +
                minLockTime;
            const newParams =
                params instanceof AgoraPartial
                    ? new AgoraPartial({ ...params, enforcedLockTime })
                    : AgoraPartial.approximateParams(
                          {
                              ...params,
                              enforcedLockTime,
                          },
                          scriptIntegerBits,
                      );
            const agoraScript = newParams.script();
            const utxos = await this.chronik
                .script('p2sh', toHex(shaRmd160(agoraScript.bytecode)))
                .utxos();
            if (utxos.utxos.length === 0) {
                return newParams;
            }
        }
    }

    private _groupHex(params: AgoraQueryParamVariants): string {
        switch (params.type) {
            case 'TOKEN_ID':
                return TOKEN_ID_PREFIX + params.tokenId;
            case 'GROUP_TOKEN_ID':
                return GROUP_TOKEN_ID_PREFIX + params.groupTokenId;
            case 'PUBKEY':
                return PUBKEY_PREFIX + params.pubkeyHex;
            default:
                throw new Error('Unsupported type');
        }
    }

    private async _allTokenIdsByPrefix(prefixHex: string): Promise<string[]> {
        const tokenIds: string[] = [];
        let nextStart: string | undefined = undefined;
        while (nextStart !== '') {
            const groups = await this.plugin.groups(
                prefixHex,
                nextStart,
                PLUGIN_GROUPS_MAX_PAGE_SIZE,
            );
            tokenIds.push(
                ...groups.groups.map(({ group }) =>
                    group.substring(prefixHex.length),
                ),
            );
            nextStart = groups.nextStart;
        }
        return tokenIds;
    }

    private async _activeOffersByGroup(
        groupHex: string,
    ): Promise<AgoraOffer[]> {
        const utxos = await this.plugin.utxos(groupHex);
        // Only token-id groups ("T" + token id) must match the offered
        // token. Pubkey and NFT group queries keep child token ids.
        const queriedTokenId = groupHex.startsWith(TOKEN_ID_PREFIX)
            ? groupHex.substring(TOKEN_ID_PREFIX.length)
            : undefined;
        return utxos.utxos.flatMap(utxo => {
            try {
                const offer = this._parseOfferUtxo(utxo, 'OPEN');
                if (!offer) {
                    return [];
                }
                if (
                    queriedTokenId !== undefined &&
                    offer.token.tokenId !== queriedTokenId
                ) {
                    return [];
                }
                return [offer];
            } catch {
                // Skip a covenant we cannot parse so one unreadable utxo
                // does not reject the whole group's book.
                return [];
            }
        });
    }

    private _parseOfferUtxo(
        utxo: Utxo,
        status: AgoraOfferStatus,
    ): AgoraOffer | undefined {
        if (utxo.plugins === undefined) {
            return undefined;
        }
        const plugin = utxo.plugins[PLUGIN_NAME];
        if (plugin === undefined) {
            return undefined;
        }
        const covenantVariant = plugin.data[0];
        switch (covenantVariant) {
            case ONESHOT_HEX:
                return this._parseOneshotOfferUtxo(utxo, plugin, status);
            case PARTIAL_HEX:
                return this._parsePartialOfferUtxo(utxo, plugin, status);
            default:
                return undefined;
        }
    }

    private _parseOneshotOfferUtxo(
        utxo: Utxo,
        plugin: PluginEntry,
        status: AgoraOfferStatus,
    ): AgoraOffer | undefined {
        if (utxo.token?.tokenType.protocol !== 'SLP') {
            // Currently only SLP supported
            return undefined;
        }
        const outputsSerHex = plugin.data[1];
        const outputsSerBytes = new Bytes(fromHex(outputsSerHex));
        const enforcedOutputs: TxOutput[] = [
            {
                sats: 0n,
                script: slpSend(
                    utxo.token.tokenId,
                    utxo.token.tokenType.number,
                    [0n, utxo.token.atoms],
                ),
            },
        ];
        while (outputsSerBytes.data.length > outputsSerBytes.idx) {
            enforcedOutputs.push(readTxOutput(outputsSerBytes));
        }
        // Do not surface offers that redirect the token away from the taker
        if (!isSafeOneshotNftEnforcedOutputs(enforcedOutputs)) {
            return undefined;
        }
        const cancelPkGroupHex = plugin.groups.find(group =>
            group.startsWith(PUBKEY_PREFIX),
        );
        if (cancelPkGroupHex === undefined) {
            return undefined;
        }
        const cancelPk = fromHex(
            cancelPkGroupHex.substring(PUBKEY_PREFIX.length),
        );
        const agoraOneshot = new AgoraOneshot({
            enforcedOutputs,
            cancelPk,
        });
        const redeemScript = agoraOneshot.script();
        let legacyCancelRedeemScript: Script | undefined;
        const legacyScript = agoraOneshot.legacyScript();
        const legacyP2shHex = toHex(
            Script.p2sh(shaRmd160(legacyScript.bytecode)).bytecode,
        );
        if (utxo.script === legacyP2shHex) {
            legacyCancelRedeemScript = legacyScript;
        }
        return new AgoraOffer({
            variant: {
                type: 'ONESHOT',
                params: agoraOneshot,
            },
            outpoint: utxo.outpoint,
            txBuilderInput: {
                prevOut: utxo.outpoint,
                signData: {
                    sats: utxo.sats,
                    redeemScript,
                },
            },
            token: utxo.token,
            status,
            legacyCancelRedeemScript,
        });
    }

    private _parsePartialOfferUtxo(
        utxo: Utxo,
        plugin: PluginEntry,
        status: AgoraOfferStatus,
    ): AgoraOffer | undefined {
        if (utxo.token === undefined) {
            return undefined;
        }

        // Plugin gives us the offer data in this form. A short or outdated
        // shape is not an offer; skip it instead of failing the group.
        const [
            _,
            numAtomsTruncBytesHex,
            numSatsTruncBytesHex,
            atomsScaleFactorHex,
            scaledTruncAtomsPerTruncSatHex,
            minAcceptedScaledTruncAtomsHex,
            enforcedLockTimeHex,
        ] = plugin.data;

        let numAtomsTruncBytes: number;
        let numSatsTruncBytes: number;
        let atomsScaleFactor: bigint;
        let scaledTruncAtomsPerTruncSat: bigint;
        let minAcceptedScaledTruncAtoms: bigint;
        let enforcedLockTime: number;
        try {
            const atomsTrunc = fromHex(numAtomsTruncBytesHex);
            const satsTrunc = fromHex(numSatsTruncBytesHex);
            if (atomsTrunc.length < 1 || satsTrunc.length < 1) {
                return undefined;
            }
            numAtomsTruncBytes = atomsTrunc[0];
            numSatsTruncBytes = satsTrunc[0];
            atomsScaleFactor = new Bytes(
                fromHex(atomsScaleFactorHex),
            ).readU64();
            scaledTruncAtomsPerTruncSat = new Bytes(
                fromHex(scaledTruncAtomsPerTruncSatHex),
            ).readU64();
            minAcceptedScaledTruncAtoms = new Bytes(
                fromHex(minAcceptedScaledTruncAtomsHex),
            ).readU64();
            enforcedLockTime = new Bytes(
                fromHex(enforcedLockTimeHex),
            ).readU32();
        } catch {
            // Short or non-hex plugin data is not an offer.
            return undefined;
        }

        if (utxo.token.tokenType.protocol === 'UNKNOWN') {
            return undefined;
        }
        // Empty and mint-baton outputs have no fungible amount to sell.
        if (utxo.token.atoms === 0n || utxo.token.isMintBaton) {
            return undefined;
        }

        // Creation caps are tighter (SLP 5, ALP 3). Indexing keeps every
        // truncation the script can still evaluate: ALP 0..5, SLP 0..7.
        const maxAtomsTruncBytes =
            utxo.token.tokenType.protocol === 'ALP' ? 5 : 7;
        if (
            !Number.isInteger(numAtomsTruncBytes) ||
            numAtomsTruncBytes < 0 ||
            numAtomsTruncBytes > maxAtomsTruncBytes ||
            !Number.isInteger(numSatsTruncBytes) ||
            numSatsTruncBytes < 0 ||
            numSatsTruncBytes > 7
        ) {
            return undefined;
        }

        // Skip a zero divisor, a zero minimum, or a value Script cannot
        // evaluate. A zero divisor aborts price math for the whole group.
        if (
            atomsScaleFactor < 1n ||
            atomsScaleFactor > MAX_SCRIPT_INT ||
            scaledTruncAtomsPerTruncSat < 1n ||
            scaledTruncAtomsPerTruncSat > MAX_SCRIPT_INT ||
            minAcceptedScaledTruncAtoms < 1n ||
            minAcceptedScaledTruncAtoms > MAX_SCRIPT_INT
        ) {
            return undefined;
        }

        const truncAtoms =
            utxo.token.atoms >> (8n * BigInt(numAtomsTruncBytes));
        if (truncAtoms * atomsScaleFactor > MAX_SCRIPT_INT) {
            return undefined;
        }

        const makerPkGroupHex = plugin.groups.find(group =>
            group.startsWith(PUBKEY_PREFIX),
        );
        if (makerPkGroupHex === undefined) {
            return undefined;
        }
        let makerPk: Uint8Array;
        try {
            makerPk = fromHex(makerPkGroupHex.substring(PUBKEY_PREFIX.length));
        } catch {
            return undefined;
        }

        const agoraPartial = new AgoraPartial({
            truncAtoms,
            numAtomsTruncBytes,
            atomsScaleFactor,
            scaledTruncAtomsPerTruncSat,
            numSatsTruncBytes,
            makerPk,
            minAcceptedScaledTruncAtoms,
            tokenId: utxo.token.tokenId,
            tokenType: utxo.token.tokenType.number,
            tokenProtocol: utxo.token.tokenType.protocol,
            scriptLen: 0x7f,
            enforcedLockTime,
            dustSats: this.dustSats,
        });
        let redeemScript: Script;
        try {
            agoraPartial.updateScriptLen();
            redeemScript = agoraPartial.script();
        } catch {
            return undefined;
        }
        // The redeem script is pushed as one element. Longer than 520 bytes
        // cannot be spent, so it is not an offer.
        if (redeemScript.bytecode.length > MAX_REDEEM_SCRIPT_BYTES) {
            return undefined;
        }
        let legacyCancelRedeemScript: Script | undefined;
        try {
            const legacyScript = agoraPartial.legacyScript();
            const legacyP2shHex = toHex(
                Script.p2sh(shaRmd160(legacyScript.bytecode)).bytecode,
            );
            if (
                utxo.script === legacyP2shHex &&
                legacyScript.bytecode.length <= MAX_REDEEM_SCRIPT_BYTES
            ) {
                legacyCancelRedeemScript = legacyScript;
            }
        } catch {
            // Ignore if legacy script cannot be constructed
        }
        return new AgoraOffer({
            variant: {
                type: 'PARTIAL',
                params: agoraPartial,
            },
            outpoint: utxo.outpoint,
            txBuilderInput: {
                prevOut: utxo.outpoint,
                signData: {
                    sats: utxo.sats,
                    redeemScript,
                },
            },
            token: utxo.token,
            status,
            legacyCancelRedeemScript,
        });
    }
}

export function scriptOps(script: Script): Op[] {
    const opsIter = script.ops();
    const ops: Op[] = [];
    let op;
    while ((op = opsIter.next()) !== undefined) {
        ops.push(op);
    }
    return ops;
}
