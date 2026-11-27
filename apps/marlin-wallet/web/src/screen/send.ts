// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import { Navigation, Screen } from '../navigation';
import { AppSettings } from '../settings';
import { DEFAULT_DUST_SATS } from 'ecash-lib';
import { ChronikClient } from 'chronik-client';
import { BuiltAction, Wallet } from 'ecash-wallet';
import { CryptoTicker, formatPrice } from 'ecash-price';
import type { MarlinPriceFetcher } from '../price';
import {
    atomsToUnit,
    calculateMaxSpendableAmount,
    calculateMaxSpendableTokenDisplay,
    estimateTransactionFee,
    estimateTokenSendFeeAndGas,
    unitToAtoms,
} from '../amount';
import { buildAction, buildTokenSendAction } from '../wallet';
import {
    activeAssetDefinition,
    activeAssetTicker,
    activeAssetDecimals,
    activeTokenId,
    allowFiatForActiveAsset,
    activeQuoteCurrency,
    formatActiveAssetAmount,
} from '../active-asset';
import { isValidECashAddress } from '../address-manager';
import { parseBip21Uri, Bip21ParseResult } from '../bip21';
import { isPayButtonTransaction } from '../deeplink';
import { config } from '../config';
import { XEC_ASSET } from '../supported-assets';
import { sendMessageToBackend, webViewLog, webViewError } from '../common';
import { t } from '../i18n';

const MIN_AMOUNT_XEC = atomsToUnit(
    Number(DEFAULT_DUST_SATS),
    XEC_ASSET.decimals,
);

export interface SendScreenParams {
    ecashWallet: Wallet;
    navigation: Navigation;
    appSettings: AppSettings;
    priceFetcher: MarlinPriceFetcher | null;
    syncWallet: () => Promise<void>;
    /**
     * Switches the header asset + wallet view for BIP21 token URIs. Used when
     * opening send with a token prefill (QR / payment deep link) and when the
     * user pastes a token URI on the send screen.
     */
    applyBip21TokenAsset: (assetKey: string) => Promise<void>;
    /**
     * Show a user-visible error (e.g. global error modal). Used when broadcast
     * fails so the payment is not presented as successful.
     */
    showError: (title: string, message: string, details?: string) => void;
}

export class SendScreen {
    private params: SendScreenParams;
    private returnToBrowser: boolean = false;
    private sendOpReturnRaw: string | undefined = undefined;
    private currentActiveAssetPrice: number | null = null;
    private currentXecPrice: number | null = null;
    private useActiveAssetPrimary: boolean = true;
    private amountDigits: number = 2;
    private minSpendablePrimary: number = MIN_AMOUNT_XEC;
    private maxSpendablePrimary: number = MIN_AMOUNT_XEC;
    /** Prevents concurrent build/broadcast from a second click or hold. */
    private isSending: boolean = false;
    private ui: {
        recipientInput: HTMLInputElement;
        sendAmountInput: HTMLInputElement;
        amountSlider: HTMLInputElement;
        feeDisplay: HTMLElement;
        confirmSendBtn: HTMLButtonElement;
        cancelSendBtn: HTMLButtonElement;
        sliderMinLabel: HTMLElement;
        sliderMaxLabel: HTMLElement;
        logoContainer: HTMLElement;
        opReturnNotice: HTMLElement;
        tickerLabel: HTMLElement;
        buttonSpan: HTMLElement;
    };

    constructor(params: SendScreenParams) {
        this.assertUIElements();
        this.params = params;
    }

    // Update wallet reference (called when wallet is reloaded)
    updateWallet(newWallet: Wallet | null): void {
        this.params.ecashWallet = newWallet;
    }

    /**
     * Plain eCash addresses parse as BIP21 with `tokenAssetKey === xec` and no
     * amount; switching assets in that case would incorrectly leave Firma (or
     * any token) mode. Only switch when the URI names a token or includes an
     * explicit amount.
     */
    private bip21PrefillRequestsAssetSwitch(
        bip21Result: Bip21ParseResult,
    ): boolean {
        return (
            bip21Result.tokenAssetKey !== XEC_ASSET.key ||
            (bip21Result.atoms !== undefined && bip21Result.atoms > 0)
        );
    }

    private async configureSendFormFromPrefill(
        prefillOptions?: Bip21ParseResult,
    ): Promise<void> {
        const decimals = activeAssetDecimals();
        const tokenId = activeTokenId();

        if (tokenId !== null) {
            // Not supported for now
            this.sendOpReturnRaw = undefined;
        }

        // Fetch current price once upon screen opening
        this.currentActiveAssetPrice = allowFiatForActiveAsset()
            ? await this.params.priceFetcher?.current({
                  source: activeQuoteCurrency(),
                  quote: this.params.appSettings.fiatCurrency,
              })
            : null;
        this.currentXecPrice = await this.params.priceFetcher?.current({
            source: CryptoTicker.XEC,
            quote: this.params.appSettings.fiatCurrency,
        });

        // Since the price and the settings won't change during the lifetime of
        // the screen, we can cache some parameters for simplicity.
        this.useActiveAssetPrimary =
            this.params.appSettings.primaryBalanceType === 'XEC' ||
            this.currentActiveAssetPrice === null;
        this.ui.sendAmountInput.step = this.useActiveAssetPrimary
            ? decimals > 0
                ? `0.${'0'.repeat(Math.max(0, decimals - 1))}1`
                : '1'
            : '0.00000001';
        this.ui.amountSlider.step = this.ui.sendAmountInput.step;
        this.amountDigits = this.useActiveAssetPrimary ? decimals : 8;

        this.ui.tickerLabel.textContent = this.useActiveAssetPrimary
            ? activeAssetTicker()
            : this.params.appSettings.fiatCurrency.toString().toUpperCase();

        this.minSpendablePrimary =
            Math.ceil(
                this.xecToPrimary(
                    !tokenId ? MIN_AMOUNT_XEC : 1 / Math.pow(10, decimals),
                ) * Math.pow(10, this.amountDigits),
            ) / Math.pow(10, this.amountDigits);
        this.maxSpendablePrimary =
            Math.floor(
                this.xecToPrimary(
                    tokenId
                        ? calculateMaxSpendableTokenDisplay(
                              this.params.ecashWallet,
                              tokenId,
                          )
                        : calculateMaxSpendableAmount(this.params.ecashWallet),
                ) * Math.pow(10, this.amountDigits),
            ) / Math.pow(10, this.amountDigits);

        // Update amount and slider input min and max attributes (in primary currency)
        this.ui.sendAmountInput.min = this.minSpendablePrimary.toFixed(
            this.amountDigits,
        );
        this.ui.sendAmountInput.max = this.maxSpendablePrimary.toFixed(
            this.amountDigits,
        );
        this.ui.amountSlider.min = this.minSpendablePrimary.toFixed(
            this.amountDigits,
        );
        this.ui.amountSlider.max = this.maxSpendablePrimary.toFixed(
            this.amountDigits,
        );
        this.ui.sliderMinLabel.textContent = this.formatPrimary(
            this.minSpendablePrimary,
        );
        this.ui.sliderMaxLabel.textContent = this.formatPrimary(
            this.maxSpendablePrimary,
        );

        // Initialize recipient address field
        if (prefillOptions) {
            // Set readonly BEFORE setting value to prevent input event from triggering BIP21 parsing
            this.ui.recipientInput.setAttribute('readonly', 'readonly');
            this.ui.recipientInput.value = prefillOptions.address;
            this.ui.recipientInput.classList.remove('invalid');
            this.ui.recipientInput.classList.add('valid'); // Mark as valid (already validated)
        } else {
            this.ui.recipientInput.value = '';
            this.ui.recipientInput.classList.remove('valid', 'invalid');
            this.ui.recipientInput.removeAttribute('readonly'); // Allow editing for manual entry
        }

        let amountPrimary: number | null = null;
        if (prefillOptions?.atoms !== undefined && prefillOptions.atoms > 0) {
            amountPrimary = this.xecToPrimary(
                atomsToUnit(prefillOptions.atoms, activeAssetDecimals()),
            );
        }

        if (amountPrimary !== null) {
            this.ui.sendAmountInput.value = amountPrimary.toFixed(
                this.amountDigits,
            );
            this.ui.amountSlider.value = amountPrimary.toFixed(
                this.amountDigits,
            );
            this.ui.sendAmountInput.setAttribute('readonly', 'readonly');
            this.ui.amountSlider.disabled = true;
        } else {
            this.ui.sendAmountInput.value = this.minSpendablePrimary.toFixed(
                this.amountDigits,
            );
            this.ui.amountSlider.value = this.minSpendablePrimary.toFixed(
                this.amountDigits,
            );
            this.ui.sendAmountInput.removeAttribute('readonly');
            this.ui.amountSlider.disabled = false;
        }

        // Defensive programming: if tokenId is set, we don't support
        // opReturnRaw. This is already asserted during parsing, so should be a
        // no-op here.
        if (!tokenId) {
            // Store opReturnRaw for use when sending transaction
            this.sendOpReturnRaw = prefillOptions?.opReturnRaw;
        }
    }

    // Show the send screen
    async show(
        prefillOptions?: Bip21ParseResult,
        returnToBrowser: boolean = false,
    ): Promise<void> {
        webViewLog('Showing send screen');

        this.isSending = false;
        this.returnToBrowser = returnToBrowser;

        if (
            prefillOptions &&
            this.bip21PrefillRequestsAssetSwitch(prefillOptions)
        ) {
            await this.params.applyBip21TokenAsset(
                prefillOptions.tokenAssetKey,
            );
        }
        await this.params.syncWallet();
        await this.configureSendFormFromPrefill(prefillOptions);

        // Setup with current behavior
        this.setupHoldToSend();

        // Update the UI elements
        this.updateSendScreenOpReturnIndicators();
        this.validateAmountField();
        this.updateFeeDisplay();

        // Re/Initialize event listeners
        this.initializeEventListeners();

        this.params.navigation.showScreen(Screen.Send);
    }

    private assertUIElements(): void {
        this.ui = {
            recipientInput: document.getElementById(
                'recipient-address',
            ) as HTMLInputElement,
            sendAmountInput: document.getElementById(
                'send-amount',
            ) as HTMLInputElement,
            amountSlider: document.getElementById(
                'amount-slider',
            ) as HTMLInputElement,
            feeDisplay: document.getElementById('fee-display'),
            confirmSendBtn: document.getElementById(
                'confirm-send',
            ) as HTMLButtonElement,
            cancelSendBtn: document.getElementById(
                'cancel-send',
            ) as HTMLButtonElement,
            sliderMinLabel: document.getElementById('slider-min-label'),
            sliderMaxLabel: document.getElementById('slider-max-label'),
            logoContainer: document.getElementById('paybutton-logo-container'),
            opReturnNotice: document.getElementById('send-op-return-notice'),
            tickerLabel: document.getElementById('ticker-label'),
            buttonSpan: document
                .getElementById('confirm-send')
                .querySelector('span'),
        };

        if (
            !this.ui.recipientInput ||
            !this.ui.sendAmountInput ||
            !this.ui.amountSlider ||
            !this.ui.feeDisplay ||
            !this.ui.confirmSendBtn ||
            !this.ui.cancelSendBtn ||
            !this.ui.sliderMinLabel ||
            !this.ui.sliderMaxLabel ||
            !this.ui.logoContainer ||
            !this.ui.opReturnNotice ||
            !this.ui.tickerLabel ||
            !this.ui.buttonSpan
        ) {
            webViewError('Missing required UI elements for send screen');
            throw new Error('Missing required UI elements for send screen');
        }
    }

    // Initialize event listeners
    private initializeEventListeners(): void {
        // Cancel button - navigate back to main screen
        this.ui.cancelSendBtn.addEventListener('click', () => {
            this.params.navigation.showScreen(Screen.Main);
        });
        // Delete existing event listeners first so we use an up-to-date this
        // and can use the cached values in the event handlers.
        this.ui.sendAmountInput.removeEventListener(
            'input',
            this.handleAmountInput,
        );
        this.ui.amountSlider.removeEventListener(
            'input',
            this.handleSliderInput,
        );
        this.ui.recipientInput.removeEventListener(
            'input',
            this.validateAddressField,
        );

        // Setup amount input listener
        this.ui.sendAmountInput.addEventListener('input', (e: Event) => {
            this.handleAmountInput(e);
            this.updateFeeDisplay();
        });

        // Setup slider listener
        this.ui.amountSlider.addEventListener('input', (e: Event) => {
            this.handleSliderInput(e);
            this.updateFeeDisplay();
        });

        // Add recipient address input listener for fee updates and validation
        this.ui.recipientInput.addEventListener('input', () => {
            this.validateAddressField();
            this.updateFeeDisplay();
        });
    }

    // Validate address field and update UI
    private validateAddressField(): void {
        const input = this.ui.recipientInput.value.trim();

        // Clear previous validation states
        this.ui.recipientInput.classList.remove('invalid');
        this.ui.recipientInput.classList.remove('valid');

        if (input === '') {
            // Empty field - no validation state
            return;
        }

        // Try to parse as BIP21 URI first (this also handles plain addresses)
        const bip21Result = parseBip21Uri(input);
        if (!bip21Result.error) {
            // Valid BIP21 URI or plain address
            // If field is readonly (set programmatically from QR/NFC), only validate the address
            // If field is editable (user paste), populate all fields from the URI
            if (this.ui.recipientInput.hasAttribute('readonly')) {
                // Just mark as valid, don't populate (already set by QR/NFC scan)
                this.ui.recipientInput.classList.add('valid');
                return;
            }

            // User pasted a BIP21 URI - populate all fields
            this.ui.recipientInput.classList.add('valid');
            void (async () => {
                try {
                    await this.handleBip21Paste(bip21Result);
                } catch (error) {
                    webViewError('Failed to apply BIP21 paste:', error);
                    this.ui.recipientInput.classList.remove('valid');
                    this.ui.recipientInput.classList.add('invalid');
                }
            })();
            return;
        }

        // Otherwise validate as a plain address.
        // This is only used for testnet where then BIP21 prefix differs from the address prefix.
        // This implies that a valid address is also a valid BIP21 URI.
        if (isValidECashAddress(input)) {
            this.ui.recipientInput.classList.add('valid');
            return;
        }

        this.ui.recipientInput.classList.add('invalid');
    }

    private async handleBip21Paste(
        bip21Result: ReturnType<typeof parseBip21Uri>,
    ): Promise<void> {
        if (bip21Result.error) {
            return;
        }

        // Do this first to ensure the asset is set before the form is
        // configured! Only do if there is some amount to prefill, or if the
        // selected token is not XEC so we know it's a bip21 request and NOT
        // only an address. An address is actually a valid BIP21 URI...
        if (this.bip21PrefillRequestsAssetSwitch(bip21Result)) {
            await this.params.applyBip21TokenAsset(bip21Result.tokenAssetKey);
        }

        await this.params.syncWallet();
        await this.configureSendFormFromPrefill(bip21Result);
        this.updateSendScreenOpReturnIndicators();
        this.validateAmountField();
        this.updateFeeDisplay();
    }

    // Helper methods for primary/secondary balance conversion
    private xecToPrimary(xec: number): number {
        return this.useActiveAssetPrimary
            ? xec
            : xec * this.currentActiveAssetPrice;
    }

    private primaryToXec(primary: number): number {
        return this.useActiveAssetPrimary
            ? primary
            : primary / this.currentActiveAssetPrice;
    }

    private formatPrimary(primary: number): string {
        const cryptoDecimals = activeAssetDecimals();
        return this.useActiveAssetPrimary
            ? formatActiveAssetAmount(primary, {
                  locale: this.params.appSettings.locale,
                  decimals: cryptoDecimals,
              })
            : formatPrice(primary, this.params.appSettings.fiatCurrency, {
                  locale: this.params.appSettings.locale,
              });
    }

    private formatSecondary(cryptoAmount: number): string | null {
        if (this.currentActiveAssetPrice === null) {
            return null;
        }

        const cryptoDecimals = activeAssetDecimals();
        return this.useActiveAssetPrimary
            ? formatPrice(
                  cryptoAmount * this.currentActiveAssetPrice,
                  this.params.appSettings.fiatCurrency,
                  { locale: this.params.appSettings.locale },
              )
            : formatActiveAssetAmount(cryptoAmount, {
                  locale: this.params.appSettings.locale,
                  decimals: cryptoDecimals,
              });
    }

    private formatSecondaryXec(xecAmount: number): string | null {
        if (this.currentXecPrice === null) {
            return null;
        }

        return this.useActiveAssetPrimary
            ? formatPrice(
                  xecAmount * this.currentXecPrice,
                  this.params.appSettings.fiatCurrency,
                  { locale: this.params.appSettings.locale },
              )
            : formatPrice(xecAmount, CryptoTicker.XEC, {
                  locale: this.params.appSettings.locale,
                  decimals: XEC_ASSET.decimals,
              });
    }

    private formatPrimaryXec(xecAmount: number): string {
        if (this.useActiveAssetPrimary) {
            return formatPrice(xecAmount, CryptoTicker.XEC, {
                locale: this.params.appSettings.locale,
                decimals: XEC_ASSET.decimals,
            });
        }
        if (this.currentXecPrice === null) {
            return formatPrice(xecAmount, CryptoTicker.XEC, {
                locale: this.params.appSettings.locale,
                decimals: XEC_ASSET.decimals,
            });
        }
        return formatPrice(
            xecAmount * this.currentXecPrice,
            this.params.appSettings.fiatCurrency,
            { locale: this.params.appSettings.locale },
        );
    }

    /**
     * PayButton payments show the PayButton logo. Other BIP21 payments with
     * `op_return_raw` show a fixed "+OP_RETURN" label (not translated).
     */
    private updateSendScreenOpReturnIndicators(): void {
        const raw = this.sendOpReturnRaw;
        const showPayButtonLogo = !!raw && isPayButtonTransaction(raw);
        this.ui.logoContainer.style.display = showPayButtonLogo
            ? 'flex'
            : 'none';

        const showGenericNotice = !!raw && !isPayButtonTransaction(raw);
        this.ui.opReturnNotice.style.display = showGenericNotice
            ? 'flex'
            : 'none';
    }

    private updateFeeDisplay(): void {
        const recipientAddress = this.ui.recipientInput.value.trim();
        let amountPrimary = parseFloat(this.ui.sendAmountInput.value);

        // Hide if address or amount is invalid
        if (
            !isValidECashAddress(recipientAddress) ||
            isNaN(amountPrimary) ||
            amountPrimary <= 0
        ) {
            this.ui.feeDisplay.style.display = 'none';
            return;
        }

        let errorMessage: string | null = null;

        if (activeTokenId() !== null) {
            this.updateFeeDisplayToken(recipientAddress, amountPrimary);
            return;
        }

        let amountXec = this.primaryToXec(amountPrimary);

        // Check for dust threshold
        if (amountXec < MIN_AMOUNT_XEC) {
            errorMessage = t('errors.amountTooSmall');
        }

        // Try to estimate fee for the requested amount (include OP_RETURN if present)
        let feeEstimateXec = estimateTransactionFee(
            this.params.ecashWallet,
            recipientAddress,
            amountXec,
            this.sendOpReturnRaw,
        );

        // Insufficient balance - calculate for max spendable amount
        if (!feeEstimateXec) {
            amountPrimary = this.maxSpendablePrimary;
            amountXec = this.primaryToXec(this.maxSpendablePrimary);
            feeEstimateXec = estimateTransactionFee(
                this.params.ecashWallet,
                recipientAddress,
                amountXec,
                this.sendOpReturnRaw,
            );
            errorMessage = t('errors.insufficientFunds');
        }

        // Build the html fee block heading depending on the error condition
        let feeBlockHeading = t('send.transactionDetails');
        let feeBlockHeadingClasses = 'title';
        if (errorMessage) {
            this.ui.feeDisplay.classList.add('error');
            feeBlockHeading = errorMessage;
            feeBlockHeadingClasses += ' error';
        } else {
            this.ui.feeDisplay.classList.remove('error');
        }

        // Format amounts for display
        const amountPrimaryFormatted = this.formatPrimary(amountPrimary);
        const amountSecondaryFormatted = this.formatSecondary(amountXec);
        const feePrimaryFormatted = this.formatPrimary(
            this.xecToPrimary(feeEstimateXec?.feeXEC ?? 0),
        );
        const feeSecondaryFormatted = this.formatSecondary(
            feeEstimateXec?.feeXEC ?? 0,
        );
        const totalPrimaryFormatted = this.formatPrimary(
            this.xecToPrimary(feeEstimateXec?.totalXEC ?? 0),
        );
        const totalSecondaryFormatted = this.formatSecondary(
            feeEstimateXec?.totalXEC ?? 0,
        );

        // Build the HTML with primary and secondary values in separate rows
        const html = `<div class="fee-info">
            <div class="fee-item ${feeBlockHeadingClasses}">
                ${feeBlockHeading}
            </div>
            <div class="fee-item">
                <span class="fee-label">${t('send.amount')}:</span>
                <div class="fee-value">
                    <span class="fee-value-primary">${amountPrimaryFormatted}</span>${
                        amountSecondaryFormatted
                            ? `<span class="fee-value-secondary">${amountSecondaryFormatted}</span>`
                            : ''
                    }
                </div>
            </div>
            <div class="fee-item">
                <span class="fee-label">${t('send.networkFee')}:</span>
                <div class="fee-value">
                    <span class="fee-value-primary">${feePrimaryFormatted}</span>${
                        feeSecondaryFormatted
                            ? `<span class="fee-value-secondary">${feeSecondaryFormatted}</span>`
                            : ''
                    }
                </div>
            </div>
            <div class="fee-item total">
                <span class="fee-label">${t('send.total')}:</span>
                <div class="fee-value">
                    <span class="fee-value-primary">${totalPrimaryFormatted}</span>${
                        totalSecondaryFormatted
                            ? `<span class="fee-value-secondary">${totalSecondaryFormatted}</span>`
                            : ''
                    }
                </div>
            </div>
        </div>
    `;

        this.ui.feeDisplay.innerHTML = html;
        this.ui.feeDisplay.style.display = 'block';
    }

    private updateFeeDisplayToken(
        recipientAddress: string,
        amountPrimary: number,
    ): void {
        const tokenId = activeTokenId();
        if (!tokenId) {
            this.ui.feeDisplay.style.display = 'none';
            return;
        }

        let errorMessage: string | null = null;
        let displayAmountPrimary = amountPrimary;

        if (displayAmountPrimary < this.minSpendablePrimary) {
            errorMessage = t('errors.amountTooSmall');
        }

        if (displayAmountPrimary > this.maxSpendablePrimary) {
            displayAmountPrimary = this.maxSpendablePrimary;
            errorMessage = t('errors.insufficientFunds');
        }

        const feeEstimate = estimateTokenSendFeeAndGas(
            this.params.ecashWallet,
            recipientAddress,
            this.primaryToXec(displayAmountPrimary),
            activeAssetDefinition(),
        );

        if (!feeEstimate && !errorMessage) {
            errorMessage = t('errors.cannotCoverFee');
        }

        let feeBlockHeading = t('send.transactionDetails');
        let feeBlockHeadingClasses = 'title';
        if (errorMessage) {
            this.ui.feeDisplay.classList.add('error');
            feeBlockHeading = errorMessage;
            feeBlockHeadingClasses += ' error';
        } else {
            this.ui.feeDisplay.classList.remove('error');
        }

        const amountPrimaryFormatted = this.formatPrimary(displayAmountPrimary);
        const amountSecondaryFormatted = this.formatSecondary(
            this.primaryToXec(displayAmountPrimary),
        );

        const feePrimaryFormatted =
            feeEstimate !== null
                ? this.formatPrimaryXec(feeEstimate.feeXEC)
                : '—';
        const feeSecondaryFormatted =
            feeEstimate !== null
                ? this.formatSecondaryXec(feeEstimate.feeXEC)
                : null;

        const html = `<div class="fee-info">
            <div class="fee-item ${feeBlockHeadingClasses}">
                ${feeBlockHeading}
            </div>
            <div class="fee-item">
                <span class="fee-label">${t('send.amount')}:</span>
                <div class="fee-value">
                    <span class="fee-value-primary">${amountPrimaryFormatted}</span>${
                        amountSecondaryFormatted
                            ? `<span class="fee-value-secondary">${amountSecondaryFormatted}</span>`
                            : ''
                    }
                </div>
            </div>
            <div class="fee-item">
                <span class="fee-label">${t('send.networkFee')} (${config.ticker}):</span>
                <div class="fee-value">
                    <span class="fee-value-primary">${feePrimaryFormatted}</span>${
                        feeSecondaryFormatted
                            ? `<span class="fee-value-secondary">${feeSecondaryFormatted}</span>`
                            : ''
                    }
                </div>
            </div>
        </div>`;

        this.ui.feeDisplay.innerHTML = html;
        this.ui.feeDisplay.style.display = 'block';
    }

    // Amount input handling to prevent more than 2 decimals
    private handleAmountInput(event: Event): void {
        const input = event.target as HTMLInputElement;
        let sanitizedValue = input.value;

        // Allow only numbers and one decimal point
        sanitizedValue = sanitizedValue.replace(/[^0-9.]/g, '');

        // Prevent multiple decimal points
        const parts = sanitizedValue.split('.');
        if (parts.length > 2) {
            sanitizedValue = parts[0] + '.' + parts.slice(1).join('');
        }

        // If there's a decimal point, limit to this.amountDigits decimal places
        if (parts.length === 2 && parts[1].length > this.amountDigits) {
            sanitizedValue =
                parts[0] + '.' + parts[1].substring(0, this.amountDigits);
        }

        // Update the input value if it was sanitized
        if (input.value !== sanitizedValue) {
            input.value = sanitizedValue;
        }

        // Update slider to match input value
        this.updateSliderFromInput();

        // Run validation after input is processed
        this.validateAmountField();
    }

    // Handle slider input
    private handleSliderInput(event: Event): void {
        const slider = event.target as HTMLInputElement;
        const valuePrimary = parseFloat(slider.value);

        this.ui.sendAmountInput.value = valuePrimary.toFixed(this.amountDigits);

        // Validate immediately without throttling
        this.validateAmountField();
    }

    // Update slider from input field
    private updateSliderFromInput(): void {
        // Input is in primary currency, convert to XEC for slider
        let valuePrimary = parseFloat(this.ui.sendAmountInput.value);

        // Clamp value to min and max spendable amounts se we don't overflow the
        // slider
        valuePrimary = Math.max(
            this.minSpendablePrimary,
            Math.min(valuePrimary, this.maxSpendablePrimary),
        );

        // Update slider value
        this.ui.amountSlider.value = valuePrimary.toString();
    }

    // Amount validation functions
    private validateAmountField(): void {
        // Do not re-enable the button while a send is in flight
        if (this.isSending) {
            this.ui.confirmSendBtn.disabled = true;
            return;
        }

        // Input is in primary currency, convert to XEC for validation
        const amountPrimary = parseFloat(this.ui.sendAmountInput.value);

        // Clear previous validation states
        this.ui.sendAmountInput.classList.remove('invalid');
        this.ui.sendAmountInput.classList.remove('valid');

        // Check if amount is valid
        if (isNaN(amountPrimary) || amountPrimary <= 0) {
            this.ui.sendAmountInput.classList.add('invalid');
            this.ui.confirmSendBtn.disabled = true;
            this.ui.buttonSpan.textContent = t('send.enterAmount');
            return;
        }

        if (amountPrimary < this.minSpendablePrimary) {
            this.ui.sendAmountInput.classList.add('invalid');
            this.ui.confirmSendBtn.disabled = true;
            this.ui.buttonSpan.textContent = `${t('send.min')}: ${this.formatPrimary(this.minSpendablePrimary)}`;
            return;
        }

        if (amountPrimary > this.maxSpendablePrimary) {
            this.ui.sendAmountInput.classList.add('invalid');
            this.ui.confirmSendBtn.disabled = true;
            this.ui.buttonSpan.textContent = `${t('send.max')}: ${this.formatPrimary(this.maxSpendablePrimary)}`;
            return;
        }

        // Amount is valid
        this.ui.sendAmountInput.classList.add('valid');
        this.ui.confirmSendBtn.disabled = false;
        this.ui.buttonSpan.textContent = this.params.appSettings
            .requireHoldToSend
            ? t('send.holdToSend')
            : t('send.send');
    }

    // Send button setup - either hold-to-send or simple click based on settings
    private setupHoldToSend(): void {
        // Re-setup send button behavior based on current app setting
        // Remove all existing event listeners by cloning and replacing
        const button = this.ui.confirmSendBtn.cloneNode(
            true,
        ) as HTMLButtonElement;
        this.ui.confirmSendBtn.parentNode?.replaceChild(
            button,
            this.ui.confirmSendBtn,
        );
        // Update the UI element reference
        this.ui.confirmSendBtn = document.getElementById(
            'confirm-send',
        ) as HTMLButtonElement;
        this.ui.buttonSpan = document
            .getElementById('confirm-send')
            .querySelector('span');

        // If hold-to-send is disabled, use simple click behavior
        if (!this.params.appSettings.requireHoldToSend) {
            button.addEventListener('click', async () => {
                await this.validateAndSend();
            });
            return;
        }

        // Hold-to-send behavior with progressive haptic feedback
        let holdTimer: number | null = null;
        let hapticInterval: number | null = null;
        let startTime = 0;
        const HOLD_DURATION = 1000; // 1 second
        const HAPTIC_INTERVAL = 50; // Haptic every 50ms for smoother continuous feel

        // Progressive haptic feedback based on elapsed time
        const triggerProgressiveHaptic = () => {
            const elapsed = Date.now() - startTime;
            const progress = Math.min(elapsed / HOLD_DURATION, 1);

            // Use selection haptic for smoother rapid feedback, transitioning to impacts
            let hapticType:
                | 'selection'
                | 'impactLight'
                | 'impactMedium'
                | 'impactHeavy' = 'selection';

            if (progress > 0.8) {
                hapticType = 'impactHeavy';
            } else if (progress > 0.5) {
                hapticType = 'impactMedium';
            } else if (progress > 0.2) {
                hapticType = 'impactLight';
            }

            sendMessageToBackend('HAPTIC_FEEDBACK', hapticType);
        };

        const startHold = (e: Event) => {
            e.preventDefault();

            // Check if button is disabled or a send is already in flight
            if (button.disabled || this.isSending) {
                return;
            }

            // Validate before starting the hold animation
            const amount = parseFloat(this.ui.sendAmountInput.value);
            const address = this.ui.recipientInput.value.trim();

            // Validate address
            if (!address || !isValidECashAddress(address)) {
                // Play warning haptic immediately
                sendMessageToBackend('HAPTIC_FEEDBACK', 'notificationWarning');
                this.ui.recipientInput.focus();
                return;
            }

            // Validate amount
            if (isNaN(amount) || amount <= 0) {
                // Play warning haptic immediately
                sendMessageToBackend('HAPTIC_FEEDBACK', 'notificationWarning');
                return;
            }

            startTime = Date.now();
            button.classList.add('holding');

            // Trigger initial haptic
            triggerProgressiveHaptic();

            // Set up continuous haptic feedback during hold
            hapticInterval = window.setInterval(() => {
                triggerProgressiveHaptic();
            }, HAPTIC_INTERVAL);

            // Set timer for completed hold — success haptic only after broadcast
            holdTimer = window.setTimeout(async () => {
                cleanup();
                await this.validateAndSend();
            }, HOLD_DURATION);
        };

        const cancelHold = () => {
            if (holdTimer === null) {
                return;
            }

            cleanup();

            // Give feedback that hold was cancelled
            const holdDuration = Date.now() - startTime;
            if (holdDuration > 300) {
                // User held for a bit but released early - give warning haptic
                sendMessageToBackend('HAPTIC_FEEDBACK', 'notificationWarning');
            }
        };

        const cleanup = () => {
            if (holdTimer !== null) {
                clearTimeout(holdTimer);
                holdTimer = null;
            }

            // Clear haptic interval
            if (hapticInterval !== null) {
                clearInterval(hapticInterval);
                hapticInterval = null;
            }

            button.classList.remove('holding');
        };

        // Mouse events
        button.addEventListener('mousedown', startHold);
        button.addEventListener('mouseup', cancelHold);
        button.addEventListener('mouseleave', cancelHold);

        // Touch events for mobile
        button.addEventListener('touchstart', startHold, { passive: false });
        button.addEventListener('touchend', cancelHold);
        button.addEventListener('touchcancel', cancelHold);
    }

    /**
     * Build and broadcast the payment. Success haptic, navigation away from
     * send, and deep-link return only run after a confirmed successful
     * broadcast — never on Chronik/network rejection.
     *
     * @returns true if the transaction was broadcast successfully
     */
    private async validateAndSend(): Promise<boolean> {
        // Reject concurrent sends before any build/broadcast work
        if (this.isSending) {
            return false;
        }

        const address = this.ui.recipientInput.value.trim();

        // Validate address
        if (!address || !isValidECashAddress(address)) {
            this.ui.recipientInput.focus();
            return false;
        }

        // Validate amount
        this.validateAmountField();
        if (this.ui.confirmSendBtn.disabled) {
            return false; // Amount validation failed
        }

        // Lock before build(): UTXO selection is sync and must not overlap
        this.isSending = true;
        this.ui.confirmSendBtn.disabled = true;

        try {
            const amountPrimary = parseFloat(this.ui.sendAmountInput.value);

            let builtAction: BuiltAction;
            let sendMessage: string;

            const tokenId = activeTokenId();
            if (tokenId !== null) {
                const amountAsset = this.primaryToXec(amountPrimary);
                let atoms: bigint;
                try {
                    atoms = BigInt(
                        unitToAtoms(amountAsset, activeAssetDecimals()),
                    );
                } catch {
                    return false;
                }
                if (atoms <= 0n) {
                    return false;
                }
                builtAction = buildTokenSendAction(
                    this.params.ecashWallet,
                    address,
                    atoms,
                    activeAssetDefinition(),
                ).build();
                sendMessage = `Sent ${amountAsset} ${activeAssetTicker()} to ${address}`;
            } else {
                const amountXec = this.primaryToXec(amountPrimary);
                const sats = unitToAtoms(amountXec, activeAssetDecimals());
                const action = buildAction(
                    this.params.ecashWallet,
                    address,
                    sats,
                    this.sendOpReturnRaw,
                );
                builtAction = action.build();
                sendMessage = `Sent ${amountXec} ${config.ticker} to ${address}`;
            }

            if (
                this.sendOpReturnRaw &&
                isPayButtonTransaction(this.sendOpReturnRaw)
            ) {
                try {
                    const paybuttonChronik = new ChronikClient([
                        'https://xec.paybutton.io',
                    ]);
                    const txsToBroadcast = builtAction.txs.map(tx =>
                        tx.toHex(),
                    );
                    await paybuttonChronik.broadcastTxs(txsToBroadcast);
                    webViewLog(`${sendMessage} via PayButton`);
                } catch (error) {
                    webViewError('PayButton broadcast failed,:', error);
                }
            }

            const broadcastResult = await builtAction.broadcast();
            if (!broadcastResult.success) {
                throw new Error(
                    broadcastResult.errors?.join(', ') ||
                        'Transaction broadcast failed',
                );
            }

            sendMessageToBackend('HAPTIC_FEEDBACK', 'notificationSuccess');
            webViewLog(sendMessage);

            this.params.navigation.showScreen(Screen.Main);

            if (this.returnToBrowser) {
                // Payment confirmed on-chain broadcast — return to the browser
                sendMessageToBackend('RETURN_TO_PREVIOUS_APP', null);
            }
            return true;
        } catch (error) {
            webViewError('Failed to send transaction:', error);
            sendMessageToBackend('HAPTIC_FEEDBACK', 'notificationWarning');
            this.params.showError(
                t('errors.transactionFailed'),
                t('errors.failedToSendTransaction'),
                error instanceof Error ? error.message : `${error}`,
            );
            return false;
        } finally {
            this.isSending = false;
            // Restore disabled state from current amount validity
            this.validateAmountField();
        }
    }
}
