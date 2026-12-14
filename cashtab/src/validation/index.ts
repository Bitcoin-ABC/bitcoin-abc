// Copyright (c) 2024-2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import BigNumber from 'bignumber.js';
import { toXec, toSatoshis, xecToNanoSatoshis, SlpDecimals } from 'wallet';
import { isValidCashAddress } from 'ecashaddrjs';
import { mnemonicToEntropy } from 'ecash-lib';
import {
    ALP_TOKEN_TYPE_STANDARD,
    OP_RETURN_MAX_BYTES,
    alpSend,
    emppScript,
    fromHex,
} from 'ecash-lib';
import * as englishWordlist from 'ecash-lib/wordlists/english.json';
import CashtabSettings, {
    cashtabSettingsValidation,
    CashtabSettingsValidation,
} from 'config/CashtabSettings';
import tokenBlacklist from 'config/tokenBlacklist';
import appConfig from 'config/app';
import { opReturn } from 'config/opreturn';
import { getStackArray } from 'ecash-lib';
import { fiatToSatoshis, StoredCashtabWallet } from 'wallet';
import CashtabCache, { UNKNOWN_TOKEN_ID } from 'config/CashtabCache';
import { STRINGIFIED_DECIMALIZED_REGEX } from 'wallet';
import { getMaxDecimalizedQty } from 'token-protocols';
import { CashtabContact } from 'config/CashtabState';
import {
    decimalizedTokenQtyToLocaleFormat,
    normalizeDecimalInput,
} from 'formatting';
import { DEFAULT_DUST_SATS } from 'ecash-lib';

export const getContactAddressError = (
    address: string,
    contacts: CashtabContact[],
): false | string => {
    const thisIsValidCashAddress = isValidCashAddress(
        address,
        appConfig.prefix,
    );
    // We do not accept prefixless input
    if (!address.startsWith(`${appConfig.prefix}:`)) {
        return `Addresses in Contacts must start with “${appConfig.prefix}:” prefix`;
    }
    if (!thisIsValidCashAddress) {
        return `Invalid address`;
    }
    for (const contact of contacts) {
        if (contact.address === address) {
            return `${address.slice(6, 9)}...${address.slice(
                -3,
            )} already in Contacts`;
        }
    }
    return false;
};

export const validateMnemonic = (
    mnemonic: string,
    wordlist = englishWordlist.words,
): boolean => {
    try {
        if (!mnemonic || !wordlist) return false;

        // Preprocess the words
        const words = mnemonic.split(' ');
        // Detect blank phrase
        if (words.length === 0) return false;

        // Validate mnemonic by attempting to convert to entropy
        // mnemonicToEntropy throws if invalid
        mnemonicToEntropy(mnemonic, wordlist);
        return true;
    } catch (err) {
        console.error(err);
        return false;
    }
};

/**
 * Validate user input XEC send amount
 * @param sendAmountXec user input for XEC send amount. Number if from amount field. May be string if from multi-send or set by bip21.
 * @param balanceSats
 * @param userLocale navigator.language if available, or default if not
 * @param selectedCurrency
 * @param fiatPrice
 * @returns true if valid, string error msg of why invalid if not
 */
const VALID_XEC_NORMALIZED_INPUT_REGEX = /^[0-9.]+$/;
export const isValidXecSendAmount = (
    sendAmount: string | number,
    balanceSats: number,
    userLocale = 'en-US',
    selectedCurrency: string = appConfig.ticker,
    fiatPrice = 0,
    /**
     * BIP21 / other wire amounts always use `.` as the decimal marker.
     * Skip locale thousands stripping so `5.50` is not read as `550` in
     * locales where `.` is the group separator (de-DE, id-ID, …).
     */
    wireFormat = false,
): boolean | string => {
    if (typeof sendAmount !== 'number' && typeof sendAmount !== 'string') {
        return 'sendAmount type must be number or string';
    }
    // Normalize locale thousands / decimal separators to a `.`-decimal string
    const normalizedAmount =
        typeof sendAmount === 'number' || wireFormat
            ? String(sendAmount)
            : normalizeDecimalInput(sendAmount, userLocale);

    // normalizedAmount is always a `.`-decimal string (number inputs are stringified)
    if (isNaN(parseFloat(normalizedAmount))) {
        return `Unable to parse sendAmount “${sendAmount}” as a number`;
    }
    // After locale normalization, amount may only contain numbers and '.'
    const xecSendAmountCharCheck =
        VALID_XEC_NORMALIZED_INPUT_REGEX.test(normalizedAmount);
    if (!xecSendAmountCharCheck) {
        return `Invalid amount “${sendAmount}”: Amount can only contain numbers and locale decimal/thousands separators.`;
    }

    const isFiatSendAmount = selectedCurrency !== appConfig.ticker;

    // If it is not a fiat send amount, reject values with more than 2 decimal places
    if (!isFiatSendAmount && normalizedAmount.includes('.')) {
        if (normalizedAmount.split('.')[1].length > appConfig.cashDecimals) {
            return `${appConfig.ticker} transactions do not support more than ${appConfig.cashDecimals} decimal places`;
        }
    }

    const sendAmountSatoshis = isFiatSendAmount
        ? fiatToSatoshis(normalizedAmount, fiatPrice)
        : toSatoshis(Number(normalizedAmount));

    if (sendAmountSatoshis <= 0) {
        return 'Amount must be > 0';
    }
    if (sendAmountSatoshis < appConfig.dustSats) {
        return `Send amount must be at least ${toXec(appConfig.dustSats)} ${
            appConfig.ticker
        }`;
    }
    if (sendAmountSatoshis > balanceSats) {
        return `Amount ${toXec(sendAmountSatoshis).toLocaleString(userLocale, {
            minimumFractionDigits: appConfig.cashDecimals,
        })} ${appConfig.ticker} exceeds wallet balance of ${toXec(
            balanceSats,
        ).toLocaleString(userLocale, { minimumFractionDigits: 2 })} ${
            appConfig.ticker
        }`;
    }
    return true;
};

export const isProbablyNotAScam = (tokenNameOrTicker: string): boolean => {
    // convert to lower case, trim leading and trailing spaces
    // split, filter then join on ' ' for cases where user inputs multiple spaces
    const sanitized = tokenNameOrTicker
        .toLowerCase()
        .trim()
        .split(' ')
        .filter(string => string)
        .join(' ');

    return !tokenBlacklist.includes(sanitized);
};

export const isValidTokenName = (tokenName: string): boolean => {
    return (
        typeof tokenName === 'string' &&
        tokenName.length > 0 &&
        tokenName.length < 68
    );
};

export const isValidTokenTicker = (tokenTicker: string): boolean => {
    return (
        typeof tokenTicker === 'string' &&
        tokenTicker.length > 0 &&
        tokenTicker.length < 13
    );
};

export const isValidTokenDecimals = (tokenDecimals: string): boolean => {
    return ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'].includes(
        tokenDecimals,
    );
};

const TOKEN_DOCUMENT_URL_REGEX = new RegExp(
    '^(https?:\\/\\/)?' + // protocol (optional)
        '((([a-z\\d]([a-z\\d-]*[a-z\\d])*)\\.)+[a-z]{2,}|' + // domain name
        '((\\d{1,3}\\.){3}\\d{1,3}))' + // OR ip (v4) address
        '(\\:\\d+)?(\\/[-a-z\\d%_().~+]*)*' + // port and path
        '(\\?[;&a-z\\d%_.~+=-]*)?' + // query string
        '(\\#[-a-z\\d_]*)?$',
    'i',
); // fragment locator

// Spec has no space limitation. Limitation is actually on available bytes in the genesis tx
// This value is chosen arbitrarily to ensure sum of all fields does not break the limit
// Since the URL must pass regex, we cannot have emojis or special characters
// So a max length of 68 corresponds to 34 bytes
export const TOKEN_DOCUMENT_URL_MAX_CHARACTERS = 68;

/**
 * Validate user input for token document URL of genesis tx for SLP1 token
 * @param url
 * @returns error msg as string or false as bool if no error
 */
export const getTokenDocumentUrlError = (url: string): false | string => {
    // This is an optional input field, so a blank string is valid (no error)
    if (url === '') {
        return false;
    }
    const isValidUrl = TOKEN_DOCUMENT_URL_REGEX.test(url);
    if (!isValidUrl) {
        return `Invalid URL`;
    }
    if (url.length > TOKEN_DOCUMENT_URL_MAX_CHARACTERS) {
        return `URL must be less than ${TOKEN_DOCUMENT_URL_MAX_CHARACTERS} characters.`;
    }
    // No error
    return false;
};

export const isValidCashtabSettings = (settings: CashtabSettings): boolean => {
    const cashtabDefaultConfig = new CashtabSettings();
    try {
        let isValidSettingParams = true;
        for (const param in cashtabDefaultConfig) {
            let isValidParam = false;

            if (
                !Object.prototype.hasOwnProperty.call(
                    settings,
                    param as keyof CashtabSettings,
                )
            ) {
                isValidParam = false;
            } else if (param === 'satsPerKb') {
                // Special validation for satsPerKb
                const settingValue = settings[
                    param as keyof CashtabSettings
                ] as number;
                const satsPerKbValidation = (
                    cashtabSettingsValidation as CashtabSettingsValidation
                )[param] as { min: number; max: number };
                isValidParam =
                    typeof settingValue === 'number' &&
                    settingValue >= satsPerKbValidation.min &&
                    settingValue <= satsPerKbValidation.max;
            } else {
                // Standard validation for other fields
                const validationArray = (
                    cashtabSettingsValidation as CashtabSettingsValidation
                )[param as keyof CashtabSettingsValidation] as any[];
                isValidParam = validationArray.some(
                    (val: any) =>
                        val === settings[param as keyof CashtabSettings],
                );
            }

            if (!isValidParam) {
                isValidSettingParams = false;
                break;
            }
        }
        const isValid = typeof settings === 'object' && isValidSettingParams;

        return isValid;
    } catch {
        return false;
    }
};

/**
 * When Cashtab adds a new setting, existing users will not have it set
 * We do not want to force these users to start with fully-wiped default settings
 * Instead, we add the missing key
 * @param {CashtabSettings} settings CashtabSettings object from localforage
 * @returns {object} migratedCashtabSettings
 */
export const migrateLegacyCashtabSettings = (
    settings: CashtabSettings,
): CashtabSettings => {
    const cashtabDefaultConfig = new CashtabSettings();
    // determine if settings are invalid because it is missing a parameter
    for (const param in cashtabDefaultConfig) {
        if (!Object.prototype.hasOwnProperty.call(settings, param)) {
            // adds the default setting for only that parameter
            (settings[param as keyof CashtabSettings] as unknown) =
                cashtabDefaultConfig[param as keyof CashtabSettings] as unknown;
        }
    }
    // Return the serialized version to ensure consistent format
    return new CashtabSettings(
        settings.fiatCurrency,
        settings.sendModal,
        settings.autoCameraOn,
        settings.hideMessagesFromUnknownSenders,
        settings.balanceVisible,
        settings.satsPerKb,
        settings.biometricLockEnabled,
        settings.pushNotificationsEnabled,
        settings.minAirdropXec,
    );
};

/**
 * Check if an array is a valid Cashtab contact list
 * A valid contact list is an array of objects
 * An empty contact list looks like [{}]
 * @param {array} contactList
 * @returns {bool}
 */
export const isValidContactList = (contactList: CashtabContact[]): boolean => {
    if (!Array.isArray(contactList)) {
        return false;
    }
    for (const contact of contactList) {
        // Must have keys 'address' and 'name'
        if (
            typeof contact === 'object' &&
            'address' in contact &&
            'name' in contact
        ) {
            // Address must be a valid XEC address, name must be a string
            const { address, name } = contact;
            if (
                isValidCashAddress(address, appConfig.prefix) &&
                typeof name === 'string'
            ) {
                // This contact is valid
                continue;
            }
            // Any single invalid contact makes the whole list invalid
            return false;
        }
        return false;
    }
    // If you get here, it's good
    return true;
};

/**
 * Validate cashtabCache object found in localforage
 * @param {object} cashtabCache
 * @returns {boolean}
 */
export const isValidCashtabCache = (cashtabCache: CashtabCache): boolean => {
    // Legacy cashtabCache is an object with key tokenInfoById
    // At this key is an object with keys of tokenId
    // We are replacing this with a map

    const existingKeys = Object.keys(cashtabCache);
    if (existingKeys.length !== 1 || existingKeys[0] !== 'tokens') {
        return false;
    }
    // Validate that there is a map at the tokens key in case localforage saved the map without
    // first converting it to a JSON at some point
    if (!(cashtabCache.tokens instanceof Map)) {
        return false;
    }

    if (typeof cashtabCache.tokens.get(UNKNOWN_TOKEN_ID) === 'undefined') {
        // Cashtab Cache is invalid if it does not include UNKNOWN_TOKEN_ID
        return false;
    }

    // Validate contents of map as shape may change

    // Initialize flag because returning from a forEach does not do what you think it does
    let isValidCachedInfo = true;

    cashtabCache.tokens.forEach(cachedInfo => {
        if (
            !('tokenType' in cachedInfo) ||
            !('genesisInfo' in cachedInfo) ||
            !('timeFirstSeen' in cachedInfo) ||
            !('genesisSupply' in cachedInfo) ||
            !('genesisOutputScripts' in cachedInfo) ||
            !('genesisMintBatons' in cachedInfo)
        ) {
            isValidCachedInfo = false;
        }
    });

    return isValidCachedInfo;
};

// TokenId regex
const TOKEN_ID_REGEX = new RegExp(/^[a-f0-9]{64}$/);
/**
 * Validate a tokenId
 * @param tokenId
 * @returns
 */
export const isValidTokenId = (tokenId: string | undefined | null): boolean => {
    if (typeof tokenId === 'undefined' || tokenId === null) {
        return false;
    }
    return TOKEN_ID_REGEX.test(tokenId);
};

/**
 * Get false if no error, or a string error for why a wallet name is invalid
 * @param name
 * @param wallets
 */
export const getWalletNameError = (
    name: string,
    wallets: StoredCashtabWallet[],
): false | string => {
    if (name === '') {
        return 'Wallet name cannot be a blank string';
    }
    if (name.trim() === '') {
        return 'Wallet name cannot be only blank spaces';
    }
    if (name.length > appConfig.localStorageMaxCharacters) {
        return `Wallet name cannot exceed ${appConfig.localStorageMaxCharacters} characters`;
    }
    for (const wallet of wallets) {
        if (wallet.name === name) {
            return `Wallet name “${name}” already exists`;
        }
    }
    return false;
};

export const isValidXecAirdrop = (xecAirdrop: string): boolean => {
    return (
        typeof xecAirdrop === 'string' &&
        xecAirdrop.length > 0 &&
        xecAirdrop.trim() != '' &&
        new BigNumber(xecAirdrop).gt(0)
    );
};

/**
 * Parse user input of addresses to exclude in an airdrop tx
 * @param airdropExclusionArray
 */
export const isValidAirdropExclusionArray = (
    airdropExclusionArray: string,
): boolean => {
    if (!airdropExclusionArray || airdropExclusionArray.length === 0) {
        return false;
    }

    const isValid = true;

    // split by comma as the delimiter
    const addressStringArray = airdropExclusionArray.split(',');

    // parse and validate each address in array
    for (const address of addressStringArray) {
        if (
            !address.startsWith(appConfig.prefix) ||
            !isValidCashAddress(address, appConfig.prefix)
        ) {
            return false;
        }
    }

    return isValid;
};

/**
 * Validate user input on Send.js for multi-input mode
 * @param userMultisendInput formData.address from Send.js screen, validated for multi-send
 * @param balanceSats user wallet balance in satoshis
 * @param userLocale navigator.language, if available, or default if not
 * @returns true if is valid, error msg about why if not
 */
export const isValidMultiSendUserInput = (
    userMultisendInput: string,
    balanceSats: number,
    userLocale: string,
): true | string => {
    if (typeof userMultisendInput !== 'string') {
        // In usage pairing to a form input, this should never happen
        return 'Input must be a string';
    }
    if (userMultisendInput.trim() === '') {
        return 'Input must not be blank';
    }
    const inputLines = userMultisendInput.split('\n');
    let totalSendSatoshis = 0;
    for (let i = 0; i < inputLines.length; i += 1) {
        if (inputLines[i].trim() === '') {
            return `Remove empty row at line ${i + 1}`;
        }

        const addressAndValueThisLine = inputLines[i].split(',');

        const elementsThisLine = addressAndValueThisLine.length;

        if (elementsThisLine < 2) {
            return `Line ${
                i + 1
            } must have address and value, separated by a comma`;
        } else if (elementsThisLine > 2) {
            return `Line ${i + 1}: Comma can only separate address and value.`;
        }

        const address = addressAndValueThisLine[0].trim();
        const isValidAddress = isValidCashAddress(address, appConfig.prefix);

        if (!isValidAddress) {
            return `Invalid address “${address}” at line ${i + 1}`;
        }

        const xecSendAmount = addressAndValueThisLine[1].trim();

        const isValidValue = isValidXecSendAmount(xecSendAmount, balanceSats);

        if (isValidValue !== true) {
            // isValidXecSendAmount returns a string explaining the error if it does not return true
            return `${isValidValue}: check value “${xecSendAmount}” at line ${
                i + 1
            }`;
        }
        // If it is valid, then we know it has appropriate decimal places
        totalSendSatoshis += toSatoshis(Number(xecSendAmount));
    }

    if (totalSendSatoshis > balanceSats) {
        return `Total amount sent (${toXec(totalSendSatoshis).toLocaleString(
            userLocale,
            { minimumFractionDigits: appConfig.cashDecimals },
        )} ${appConfig.ticker}) exceeds wallet balance of ${toXec(
            balanceSats,
        ).toLocaleString(userLocale, {
            minimumFractionDigits: appConfig.cashDecimals,
        })} ${appConfig.ticker}`;
    }
    // If you make it here, all good
    return true;
};

/**
 * Validate token send-to-many textarea (CSV lines: address,decimalizedTokenQty).
 * Empty lines (after trim) are invalid; {@link parseTokenMultisendRows} uses the same rule and throws if violated.
 * @param userMultisendInput textarea value
 * @param tokenBalance decimalized wallet balance for this token
 * @param decimals token decimals (0–9)
 * @param tokenProtocol SLP or ALP
 * @param userLocale navigator.language or default
 */
export const isValidTokenMultiSendUserInput = (
    userMultisendInput: string,
    tokenBalance: string,
    decimals: SlpDecimals,
    tokenProtocol: 'SLP' | 'ALP',
    userLocale: string,
): true | string => {
    if (typeof userMultisendInput !== 'string') {
        return 'Input must be a string';
    }
    if (userMultisendInput.trim() === '') {
        return 'Input must not be blank';
    }
    const maxQty = getMaxDecimalizedQty(decimals, tokenProtocol);
    const inputLines = userMultisendInput.split('\n');
    let totalBn = new BigNumber(0);
    const tokenBalanceBn = new BigNumber(tokenBalance);

    for (let i = 0; i < inputLines.length; i += 1) {
        if (inputLines[i].trim() === '') {
            return `Remove empty row at line ${i + 1}`;
        }
        const addressAndValueThisLine = inputLines[i].split(',');
        if (addressAndValueThisLine.length < 2) {
            return `Line ${
                i + 1
            } must have address and token qty, separated by a comma`;
        }
        if (addressAndValueThisLine.length > 2) {
            return `Line ${
                i + 1
            }: Comma can only separate address and token qty.`;
        }
        const address = addressAndValueThisLine[0].trim();
        if (!isValidCashAddress(address, appConfig.prefix)) {
            return `Invalid address “${address}” at line ${i + 1}`;
        }
        const qty = addressAndValueThisLine[1].trim();
        if (qty === '') {
            return `Token qty is required at line ${i + 1}`;
        }
        if (!STRINGIFIED_DECIMALIZED_REGEX.test(qty)) {
            return `Invalid token qty format at line ${i + 1}`;
        }
        if (qty === '0') {
            return `Token qty must be > 0 at line ${i + 1}`;
        }
        const qtyBn = new BigNumber(qty);
        if (qtyBn.gt(maxQty)) {
            return `Token qty at line ${
                i + 1
            } exceeds max supported qty for this token in one output (${maxQty})`;
        }
        if (qty.includes('.')) {
            if (qty.split('.')[1].length > decimals) {
                if (decimals === 0) {
                    return `This token does not support decimal places (line ${
                        i + 1
                    })`;
                }
                return `Max ${decimals} decimal place${
                    decimals === 1 ? '' : 's'
                } at line ${i + 1}`;
            }
        }
        totalBn = totalBn.plus(qtyBn);
    }

    if (totalBn.gt(tokenBalanceBn)) {
        return `Total token amount sent (${decimalizedTokenQtyToLocaleFormat(
            totalBn.toFixed(),
            userLocale,
        )}) exceeds wallet balance of ${decimalizedTokenQtyToLocaleFormat(
            tokenBalance,
            userLocale,
        )}`;
    }
    return true;
};

const VALID_LOWERCASE_HEX_REGEX = /^[a-f0-9]+$/;
/**
 * Validate bip21 op_return_raw input
 * @param opReturnRaw user input (or webapp tx input) for bip21 op_return_raw
 */
export const getOpReturnRawError = (opReturnRaw: string): false | string => {
    if (opReturnRaw === '') {
        return 'Cashtab will not send an empty op_return_raw';
    }
    if (opReturnRaw.startsWith(opReturn.opReturnPrefixHex)) {
        return `op_return_raw will have OP_RETURN (6a) prepended automatically`;
    }
    if (!VALID_LOWERCASE_HEX_REGEX.test(opReturnRaw)) {
        return `Input must be lowercase hex a-f 0-9.`;
    }
    if (
        // Divide hex string length by 2 to get byte count
        opReturnRaw.length / 2 >
        opReturn.opreturnParamByteLimit
    ) {
        return `op_return_raw exceeds ${opReturn.opreturnParamByteLimit} bytes`;
    }
    if (opReturnRaw.length % 2 !== 0) {
        return `op_return_raw input must be in hex bytes. Length of input must be divisible by two.`;
    }
    if (!nodeWillAcceptOpReturnRaw(opReturnRaw)) {
        return 'Invalid OP_RETURN';
    }
    // No error
    return false;
};

/**
 * BIP21 token txs will have 1 or 2 outputs
 * firma will only work for ALP sends
 * Set a max of 223 bytes less the space taken by 2 ALP outputs (send and change)
 */
const EMPP_OPRETURN_BYTECOUNT_ALP_SEND_WITH_CHANGE = 58; // e.g. 6a5037534c5032000453454e44f0cb08302c4bbc665b6241592b19fd37ec5d632f323e9ab14fdb75d57f94870302790b000000001aed02000000
const FIRMA_PUSH_MAX_BYTECOUNT =
    opReturn.opreturnParamByteLimit -
    EMPP_OPRETURN_BYTECOUNT_ALP_SEND_WITH_CHANGE;
/**
 * Validate bip21 firma input
 * @param firmaPush user input (or webapp tx input) for bip21 firma
 */
export const getFirmaPushError = (firmaPush: string): false | string => {
    if (firmaPush === '') {
        return 'firma push cannot be empty';
    }
    if (!VALID_LOWERCASE_HEX_REGEX.test(firmaPush)) {
        return `firma push must be lowercase hex a-f 0-9.`;
    }
    if (firmaPush.startsWith(opReturn.opReturnPrefixHex)) {
        return `firma push cannot start with OP_RETURN ('6a')`;
    }
    const BYTE_LENGTH_HEX = 2;
    if (firmaPush.length % BYTE_LENGTH_HEX !== 0) {
        return `firma input must be in hex bytes. Length of firma push must be divisible by two.`;
    }

    const firmaPushBytecount = firmaPush.length / BYTE_LENGTH_HEX;
    if (firmaPushBytecount > FIRMA_PUSH_MAX_BYTECOUNT) {
        // NB in practice the limit for firma will be lower
        // We do not fully test it here bc it is dynamic (depends on other pushes) and
        // will be caught by the tx broadcast
        return `firma is ${firmaPushBytecount} bytes; exceeds max ${FIRMA_PUSH_MAX_BYTECOUNT} bytes`;
    }

    // No error
    return false;
};

/**
 * Validate input_data_raw (Cashtab-only BIP21 param for p2shInputData).
 * First 4 bytes are the lokad; data follows. Not in BIP21 spec.
 * @param inputDataRaw user input for input_data_raw param
 * @param maxBytes maximum allowed bytes (default: 100)
 */
export const getInputDataRawError = (
    inputDataRaw: string,
    maxBytes = 100,
): false | string => {
    if (inputDataRaw === '') {
        return 'Cashtab will not send an empty input_data_raw';
    }
    if (!VALID_LOWERCASE_HEX_REGEX.test(inputDataRaw)) {
        return `Input must be lowercase hex a-f 0-9.`;
    }
    const BYTE_LENGTH_HEX = 2;
    if (inputDataRaw.length % BYTE_LENGTH_HEX !== 0) {
        return `input_data_raw input must be in hex bytes. Length of input must be divisible by two.`;
    }
    const byteCount = inputDataRaw.length / BYTE_LENGTH_HEX;
    if (byteCount < 4) {
        return `input_data_raw must be at least 4 bytes (first 4 bytes are the lokad)`;
    }
    if (byteCount > maxBytes) {
        return `input_data_raw exceeds ${maxBytes} bytes`;
    }
    return false;
};

/**
 * Validate bip21 empp_raw input
 * @param emppRaw user input (or webapp tx input) for bip21 empp_raw
 * @param maxBytes maximum allowed bytes for the EMPP push (default: 100)
 */
export const getEmppRawError = (
    emppRaw: string,
    maxBytes = 100,
): false | string => {
    if (emppRaw === '') {
        return 'Cashtab will not send an empty empp_raw';
    }
    if (!VALID_LOWERCASE_HEX_REGEX.test(emppRaw)) {
        return `Input must be lowercase hex a-f 0-9.`;
    }
    const BYTE_LENGTH_HEX = 2;
    if (emppRaw.length / BYTE_LENGTH_HEX > maxBytes) {
        return `empp_raw exceeds ${maxBytes} bytes`;
    }
    if (emppRaw.length % BYTE_LENGTH_HEX !== 0) {
        return `empp_raw input must be in hex bytes. Length of input must be divisible by two.`;
    }
    // No error
    return false;
};

/**
 * Error when an ALP SEND plus firma / empp_raw DATA pushes would exceed the
 * relay OP_RETURN size. input_data_raw is not part of that OP_RETURN.
 * Amounts do not change the encoded size, so each recipient is 1 atom.
 * The parser does not know whether the wallet will add a token-change
 * output, so the estimate reserves one extra recipient (6 bytes).
 * @param tokenId ALP token id
 * @param recipientCount number of token recipient outputs in the SEND,
 *        not counting a possible change output
 * @param dataPushesHex firma and empp_raw pushes, in send order
 */
export const getCombinedAlpOpReturnError = (
    tokenId: string,
    recipientCount: number,
    dataPushesHex: string[],
): false | string => {
    if (dataPushesHex.length === 0 || !isValidTokenId(tokenId)) {
        return false;
    }
    const outputCount = Math.max(recipientCount, 1) + 1;
    const atoms = Array.from({ length: outputCount }, () => 1n);
    try {
        const script = emppScript([
            alpSend(tokenId, ALP_TOKEN_TYPE_STANDARD.number, atoms),
            ...dataPushesHex.map(hex => fromHex(hex)),
        ]);
        if (script.bytecode.length > OP_RETURN_MAX_BYTES) {
            return `Combined ALP OP_RETURN is ${script.bytecode.length} bytes, which exceeds the ${OP_RETURN_MAX_BYTES}-byte OP_RETURN limit`;
        }
    } catch (err) {
        console.error(err);
        return 'Invalid ALP OP_RETURN';
    }
    return false;
};

/**
 * Test a bip21 op_return_raw param to see if an eCash node will accept it
 * @param opReturnRaw
 */
export const nodeWillAcceptOpReturnRaw = (opReturnRaw: string): boolean => {
    try {
        if (opReturnRaw === '') {
            // No empty OP_RETURN for this param per ecash bip21 spec
            return false;
        }

        // Use validation from ecash-lib method
        // Apply .toLowerCase() to support uppercase, lowercase, or mixed case input
        getStackArray(
            `${opReturn.opReturnPrefixHex}${opReturnRaw.toLowerCase()}`,
        );

        return true;
    } catch {
        return false;
    }
};

// TODO define and move this to SendXec screen
// Handle when convert SendXec to ts
interface SendXecFormData {
    amount: string;
    address: string;
    multiAddressInput: string;
    airdropTokenId: string;
    cashtabMsg: string;
    opReturnRaw: string;
}
// Should the Send button be disabled on the SendXec screen
export const shouldSendXecBeDisabled = (
    formData: SendXecFormData,
    balanceSats: number,
    apiError: boolean,
    sendAmountError: false | string,
    sendAddressError: false | string,
    multiSendAddressError: false | string,
    sendWithCashtabMsg: boolean,
    cashtabMsgError: false | string,
    sendWithOpReturnRaw: boolean,
    opReturnRawError: false | string,
    inputDataRawError: false | string,
    priceApiError: boolean,
    isOneToManyXECSend: boolean,
): boolean => {
    return (
        // Disabled if no user inputs
        (formData.multiAddressInput === '' &&
            formData.amount === '' &&
            formData.address === '') ||
        // Disabled if we are on SendToOne mode and address or amount is blank
        (!isOneToManyXECSend &&
            (formData.amount === '' || formData.address === '')) ||
        // Disabled if user has no balance
        balanceSats === 0 ||
        // Disabled if apiError (wallet unable to sync utxo set with chronik)
        apiError ||
        // Disabled if send amount fails validation
        sendAmountError !== false ||
        // Disabled if address fails validation
        sendAddressError !== false ||
        // Disabled if msg fails validation AND we are sending the msg
        (sendWithCashtabMsg && cashtabMsgError !== false) ||
        // Disabled if op_return_raw fails validation AND we are sending with op_return_raw
        (sendWithOpReturnRaw && opReturnRawError !== false) ||
        // Disabled if input_data_raw in BIP21 fails validation
        inputDataRawError !== false ||
        // Disabled if we do not have a fiat price AND the user is attempting to send fiat
        priceApiError ||
        // Disabled if send to many and we have a send to many validation error
        (isOneToManyXECSend && multiSendAddressError !== false) ||
        // Disabled if send to many and send to many input is blank
        (isOneToManyXECSend && formData.multiAddressInput === '')
    );
};

export interface CashtabParsedAddressInfo {
    address: { value: null | string; error: false | string };
    amount?: { value: null | string; error: false | string };
    queryString?: { value: string; error: false | string };
    parsedAdditionalXecOutputs?: {
        value: null | [string, string][];
        error: false | string;
    };
    op_return_raw?: { value: null | string; error: false | string };
    empp_raw?: { value: null | string; error: false | string };
    input_data_raw?: { value: null | string; error: false | string };
    token_id?: { value: null | string; error: false | string };
    token_decimalized_qty?: { value: null | string; error: false | string };
    parsedAdditionalTokenOutputs?: {
        value: null | [string, string][];
        error: false | string;
    };
    firma?: { value: null | string; error: false | string };
}

/**
 * Parse an address string with bip21 params for use in Cashtab
 * @param addressString User input into the send field of Cashtab.
 * Must be validated for bip21 and Cashtab supported features
 * For now, Cashtab supports only
 * amount - amount to be sent in XEC
 * opreturn - raw hex for opreturn output
 * additional addr & amount - multiple outputs for XEC txs
 * token_id - only for token send txs
 * token_decimalized_qty - only for token send txs
 * @param balanceSats user wallet balance in satoshis
 * @param userLocale navigator.language if available, or default value if not
 */
export function parseAddressInput(
    addressInput: string,
    balanceSats: number,
    userLocale = appConfig.defaultLocale,
): CashtabParsedAddressInfo {
    // Build return obj
    const parsedAddressInput: CashtabParsedAddressInfo = {
        address: { value: null, error: false },
    };

    // Reject non-string input
    if (typeof addressInput !== 'string') {
        parsedAddressInput.address.error = 'Address must be a string';
        return parsedAddressInput;
    }

    // Parse address string for parameters
    const paramCheck = addressInput.split('?');

    const cleanAddress = paramCheck[0];

    // Set cleanAddress to addressInfo.address.value even if validation fails
    // If there is an error, this will be set later
    parsedAddressInput.address.value = cleanAddress;

    // Validate address
    const isValidAddr = isValidCashAddress(cleanAddress, appConfig.prefix);

    if (!isValidAddr) {
        // If this is an invalid address
        if (isValidCashAddress(cleanAddress, 'etoken')) {
            // If this is a valid etoken address
            parsedAddressInput.address.error = `eToken addresses are not supported for ${appConfig.ticker} sends`;
        } else {
            // If your address is not a valid address and not a valid etoken address
            parsedAddressInput.address.error = `Invalid address`;
        }
    }

    // Check for parameters
    if (paramCheck.length > 1) {
        // add other keys

        const queryString = paramCheck[1];
        parsedAddressInput.queryString = { value: queryString, error: false };

        // Note that URLSearchParams is not an array
        // https://developer.mozilla.org/en-US/docs/Web/API/URLSearchParams
        const addrParams = new URLSearchParams(queryString);

        const supportedParams = [
            'amount',
            'op_return_raw',
            'empp_raw',
            'input_data_raw',
            'addr',
        ];

        // Iterate over params to check for valid and/or invalid params
        // Set a flag -- the first time we see the 'amount' param, it is for the bip21 starting address
        let firstAmount = true;
        // Set a flag -- per spec, nth outputs must be addr=<address> followed immediately by amount= for that address
        let precedingParamAddr: boolean | string = false;

        // Tempting to make additionalXecOutputs a map of address => amount
        // However, we want to support the use case of multiple outputs of different amounts going to the same address
        const additionalXecOutputs: [string, string][] = [];
        // Flag as any duplication of this param is off spec
        let opReturnRawOccurred = false;
        let emppRawOccurred = false;
        let inputDataRawOccurred = false;

        if (addrParams.has('token_id')) {
            // Parse bip21 for token send tx
            const allowedParams = [
                'token_id',
                'token_decimalized_qty',
                'firma',
                'empp_raw',
                'input_data_raw',
                'addr',
            ];
            const hasUnsupportedTokenParam = [...addrParams.keys()].some(
                key => !allowedParams.includes(key),
            );
            if (hasUnsupportedTokenParam) {
                parsedAddressInput.queryString.error = `Invalid bip21 token tx: bip21 token txs may only include the params token_id, token_decimalized_qty (optional), addr (optional), firma (optional), empp_raw (optional), and input_data_raw (optional)`;
                return parsedAddressInput;
            }

            let precedingTokenAddr: false | string = false;
            const additionalTokenOutputs: [string, string][] = [];
            let seenTokenId = false;
            let seenBaseTokenQty = false;
            let seenFirma = false;
            let seenEmppRaw = false;
            let seenInputDataRaw = false;

            const setTokenQtyError = (value: string | null): false | string => {
                return typeof value === 'string' &&
                    STRINGIFIED_DECIMALIZED_REGEX.test(value)
                    ? false
                    : 'Invalid token_decimalized_qty';
            };

            for (const [key, value] of addrParams) {
                if (
                    precedingTokenAddr !== false &&
                    key !== 'token_decimalized_qty'
                ) {
                    parsedAddressInput.queryString.error = `No token_decimalized_qty key for addr ${precedingTokenAddr}`;
                    parsedAddressInput.parsedAdditionalTokenOutputs = {
                        value: null,
                        error: parsedAddressInput.queryString.error,
                    };
                    return parsedAddressInput;
                }

                if (key === 'token_id') {
                    if (seenTokenId) {
                        parsedAddressInput.queryString.error =
                            'Duplicated token_id param';
                        return parsedAddressInput;
                    }
                    seenTokenId = true;
                    parsedAddressInput.token_id = {
                        value,
                        error: isValidTokenId(value)
                            ? false
                            : 'token_id is not a valid tokenId',
                    };
                    continue;
                }

                if (key === 'token_decimalized_qty') {
                    if (precedingTokenAddr !== false) {
                        additionalTokenOutputs.push([
                            precedingTokenAddr,
                            value,
                        ]);
                        if (!parsedAddressInput.parsedAdditionalTokenOutputs) {
                            parsedAddressInput.parsedAdditionalTokenOutputs = {
                                value: null,
                                error: false,
                            };
                        }
                        parsedAddressInput.parsedAdditionalTokenOutputs.value =
                            additionalTokenOutputs;
                        precedingTokenAddr = false;
                    } else if (!seenBaseTokenQty) {
                        seenBaseTokenQty = true;
                        parsedAddressInput.token_decimalized_qty = {
                            value,
                            error: setTokenQtyError(value),
                        };
                    } else {
                        parsedAddressInput.queryString.error =
                            'The token_decimalized_qty param appears without a corresponding addr param';
                        return parsedAddressInput;
                    }
                    continue;
                }

                if (key === 'addr') {
                    if (!parsedAddressInput.parsedAdditionalTokenOutputs) {
                        parsedAddressInput.parsedAdditionalTokenOutputs = {
                            value: null,
                            error: false,
                        };
                    }
                    const isValidNthAddress = isValidCashAddress(
                        value,
                        appConfig.prefix,
                    );
                    if (!isValidNthAddress) {
                        parsedAddressInput.parsedAdditionalTokenOutputs.error = `Invalid address “${value}”`;
                        parsedAddressInput.queryString.error =
                            parsedAddressInput.parsedAdditionalTokenOutputs.error;
                        return parsedAddressInput;
                    }
                    precedingTokenAddr = value;
                    continue;
                }

                if (key === 'firma') {
                    if (seenFirma) {
                        parsedAddressInput.queryString.error =
                            'Duplicated firma param';
                        return parsedAddressInput;
                    }
                    seenFirma = true;
                    parsedAddressInput.firma = {
                        value,
                        error: getFirmaPushError(value),
                    };
                    continue;
                }

                if (key === 'empp_raw') {
                    if (seenEmppRaw) {
                        parsedAddressInput.queryString.error =
                            'Duplicated empp_raw param';
                        return parsedAddressInput;
                    }
                    seenEmppRaw = true;
                    parsedAddressInput.empp_raw = {
                        value,
                        error: getEmppRawError(value),
                    };
                    continue;
                }

                if (key === 'input_data_raw') {
                    if (seenInputDataRaw) {
                        parsedAddressInput.queryString.error =
                            'Duplicated input_data_raw param';
                        return parsedAddressInput;
                    }
                    seenInputDataRaw = true;
                    parsedAddressInput.input_data_raw = {
                        value,
                        error: getInputDataRawError(value),
                    };
                }
            }

            if (precedingTokenAddr !== false) {
                parsedAddressInput.queryString.error = `No token_decimalized_qty key for addr ${precedingTokenAddr}`;
                if (
                    typeof parsedAddressInput.parsedAdditionalTokenOutputs !==
                    'undefined'
                ) {
                    parsedAddressInput.parsedAdditionalTokenOutputs.error =
                        parsedAddressInput.queryString.error;
                }
                return parsedAddressInput;
            }

            const dataPushesHex: string[] = [];
            if (
                parsedAddressInput.firma?.error === false &&
                typeof parsedAddressInput.firma.value === 'string'
            ) {
                dataPushesHex.push(parsedAddressInput.firma.value);
            }
            if (
                parsedAddressInput.empp_raw?.error === false &&
                typeof parsedAddressInput.empp_raw.value === 'string'
            ) {
                dataPushesHex.push(parsedAddressInput.empp_raw.value);
            }
            if (
                dataPushesHex.length > 0 &&
                parsedAddressInput.token_id?.error === false &&
                typeof parsedAddressInput.token_id.value === 'string'
            ) {
                const recipientCount = Math.max(
                    (seenBaseTokenQty ? 1 : 0) + additionalTokenOutputs.length,
                    1,
                );
                const combinedOpReturnError = getCombinedAlpOpReturnError(
                    parsedAddressInput.token_id.value,
                    recipientCount,
                    dataPushesHex,
                );
                if (typeof combinedOpReturnError === 'string') {
                    if (parsedAddressInput.empp_raw?.error === false) {
                        parsedAddressInput.empp_raw.error =
                            combinedOpReturnError;
                    } else if (parsedAddressInput.firma?.error === false) {
                        parsedAddressInput.firma.error = combinedOpReturnError;
                    }
                }
            }
        } else if (addrParams.has('token_decimalized_qty')) {
            // This is an invalid bip21 token tx
            // Set a query string error
            parsedAddressInput.queryString.error = `Invalid bip21 token tx: token_id must be specified if token_decimalized_qty is specified`;
            // Stop parsing
            return parsedAddressInput;
        } else {
            // Parse bip21 for non-token txs
            for (const [key, value] of addrParams) {
                if (precedingParamAddr !== false) {
                    // If the preceding param was addr, then this has to be amount, otherwise off spec
                    if (key !== 'amount') {
                        if (
                            typeof parsedAddressInput.parsedAdditionalXecOutputs !==
                            'undefined'
                        ) {
                            parsedAddressInput.parsedAdditionalXecOutputs.error = `No amount key for addr ${precedingParamAddr}`;
                        }
                        return parsedAddressInput;
                    }
                    // Validate the amount (BIP21 amounts are always wire-format)
                    const isValidXecSendAmountOrErrorMsg = isValidXecSendAmount(
                        value,
                        balanceSats,
                        userLocale,
                        appConfig.ticker,
                        0,
                        true,
                    );
                    if (isValidXecSendAmountOrErrorMsg !== true) {
                        if (
                            typeof parsedAddressInput.parsedAdditionalXecOutputs !==
                            'undefined'
                        ) {
                            parsedAddressInput.parsedAdditionalXecOutputs.error = `Invalid amount ${value} for address ${precedingParamAddr}: ${isValidXecSendAmountOrErrorMsg}`;
                        }
                        return parsedAddressInput;
                    } else {
                        additionalXecOutputs.push([precedingParamAddr, value]);
                    }

                    // Reset the flag
                    precedingParamAddr = false;

                    // Go to the next param
                    continue;
                }

                if (!supportedParams.includes(key)) {
                    // queryString error
                    // Keep parsing for other params though
                    parsedAddressInput.queryString.error = `Unsupported param “${key}”`;
                }
                if (key === 'addr') {
                    // nth output address param
                    // So, we will return a parsedAdditionalXecOutputs key
                    parsedAddressInput.parsedAdditionalXecOutputs = {
                        value: null,
                        error: false,
                    };

                    const nthAddress = value;
                    // address validation
                    // Note: for now, Cashtab only supports valid cash addresses for secondary outputs
                    const isValidNthAddress = isValidCashAddress(
                        nthAddress,
                        appConfig.prefix,
                    );
                    if (!isValidNthAddress) {
                        //
                        // If your address is not a valid address
                        parsedAddressInput.parsedAdditionalXecOutputs.error = `Invalid address “${nthAddress}”`;
                        // We do not return a value for parsedAdditionalXecOutputs if there is a validation error
                        return parsedAddressInput;
                    }
                    // set precedingParamAddr flag to the address
                    // In this way we can validate bip21 spec and set the amount for this address by the next param
                    precedingParamAddr = nthAddress;
                }
                if (key === 'amount') {
                    if (!firstAmount) {
                        // We should only get to this block for the first amount
                        // If we get here otherwise, it means we are missing the corresponding 'addr' param for this amount
                        // Set a query string error
                        parsedAddressInput.queryString.error = `The amount param appears without a corresponding addr param`;
                        if (typeof parsedAddressInput.amount !== 'undefined') {
                            // Do not return an amount value, since it is ambiguous
                            parsedAddressInput.amount.value = null;
                            parsedAddressInput.amount.error = `Duplicated amount param without matching address`;
                        }

                        // Stop parsing
                        return parsedAddressInput;
                    }
                    // Handle Cashtab-supported bip21 param 'amount'
                    const amount = value;
                    parsedAddressInput.amount = { value: amount, error: false };

                    // BIP21 amounts are always wire-format (`.` decimal)
                    const validXecSendAmount = isValidXecSendAmount(
                        amount,
                        balanceSats,
                        userLocale,
                        appConfig.ticker,
                        0,
                        true,
                    );
                    if (validXecSendAmount !== true) {
                        // If the result of isValidXecSendAmount is not true, it is an error msg explaining wy
                        parsedAddressInput.amount.error = validXecSendAmount;
                    }

                    if (firstAmount) {
                        // Unset the firstAmount flag so that we correctly parse nth outputs
                        firstAmount = false;
                    }
                }
                if (key === 'op_return_raw') {
                    if (opReturnRawOccurred) {
                        // Set a query string error
                        parsedAddressInput.queryString.error = `The op_return_raw param may not appear more than once`;
                        if (
                            typeof parsedAddressInput.op_return_raw !==
                            'undefined'
                        ) {
                            // Do not return an op_return_raw value, since it is ambiguous
                            parsedAddressInput.op_return_raw.value = null;
                            parsedAddressInput.op_return_raw.error = `Duplicated op_return_raw param`;
                        }
                        // Stop parsing
                        return parsedAddressInput;
                    }
                    opReturnRawOccurred = true;
                    // Handle Cashtab-supported bip21 param 'op_return_raw'
                    const opreturnParam = value;
                    parsedAddressInput.op_return_raw = {
                        value: opreturnParam,
                        error: false,
                    };
                    const opReturnRawError = getOpReturnRawError(opreturnParam);
                    if (opReturnRawError !== false) {
                        // If we have an invalid op_return_raw param, set error
                        parsedAddressInput.op_return_raw.error = `Invalid op_return_raw param: ${opReturnRawError}`;
                    }
                }
                if (key === 'empp_raw') {
                    if (emppRawOccurred) {
                        // Set a query string error
                        parsedAddressInput.queryString.error = `The empp_raw param may not appear more than once`;
                        if (
                            typeof parsedAddressInput.empp_raw !== 'undefined'
                        ) {
                            // Do not return an empp_raw value, since it is ambiguous
                            parsedAddressInput.empp_raw.value = null;
                            parsedAddressInput.empp_raw.error = `Duplicated empp_raw param`;
                        }
                        // Stop parsing
                        return parsedAddressInput;
                    }
                    emppRawOccurred = true;
                    // Handle Cashtab-supported bip21 param 'empp_raw'
                    const emppRawParam = value;
                    parsedAddressInput.empp_raw = {
                        value: emppRawParam,
                        error: false,
                    };
                    const emppRawError = getEmppRawError(emppRawParam);
                    if (emppRawError !== false) {
                        // If we have an invalid empp_raw param, set error
                        parsedAddressInput.empp_raw.error = `Invalid empp_raw param: ${emppRawError}`;
                    }
                }
                if (key === 'input_data_raw') {
                    if (inputDataRawOccurred) {
                        parsedAddressInput.queryString.error = `The input_data_raw param may not appear more than once`;
                        if (
                            typeof parsedAddressInput.input_data_raw !==
                            'undefined'
                        ) {
                            parsedAddressInput.input_data_raw.value = null;
                            parsedAddressInput.input_data_raw.error = `Duplicated input_data_raw param`;
                        }
                        return parsedAddressInput;
                    }
                    inputDataRawOccurred = true;
                    const inputDataRawParam = value;
                    parsedAddressInput.input_data_raw = {
                        value: inputDataRawParam,
                        error: false,
                    };
                    const inputDataRawError =
                        getInputDataRawError(inputDataRawParam);
                    if (inputDataRawError !== false) {
                        parsedAddressInput.input_data_raw.error = `Invalid input_data_raw param: ${inputDataRawError}`;
                    }
                }
            }

            // Catch a bip21 syntax error where the LAST param was addr
            if (precedingParamAddr !== false) {
                if (
                    typeof parsedAddressInput.parsedAdditionalXecOutputs !==
                    'undefined'
                ) {
                    parsedAddressInput.parsedAdditionalXecOutputs.error = `No amount key for addr ${precedingParamAddr}`;
                }
                return parsedAddressInput;
            }
            if (additionalXecOutputs.length > 0) {
                // If we have secondary outputs, include them
                if (
                    typeof parsedAddressInput.parsedAdditionalXecOutputs
                        ?.value !== 'undefined'
                ) {
                    parsedAddressInput.parsedAdditionalXecOutputs.value =
                        additionalXecOutputs;
                }
            }
        }
    }

    return parsedAddressInput;
}

/**
 * Determine if a given object is a valid StoredCashtabWallet
 * We use this function to determine if we need to migrate storage
 * @param wallet Cashtab wallet object
 */
export const isValidStoredCashtabWallet = (
    wallet: StoredCashtabWallet | false,
): boolean => {
    if (wallet === false) {
        // Unset cashtab wallet
        return false;
    }
    if (typeof wallet !== 'object') {
        // Wallet must be an object
        return false;
    }

    // NB we are only really validating storedWallets here as this function is only used in tests, for now
    // When we have another migration, will need to update this
    const baseValid =
        typeof wallet.sk === 'string' &&
        typeof wallet.pk === 'string' &&
        typeof wallet.address === 'string' &&
        typeof wallet.hash === 'string' &&
        typeof wallet.mnemonic === 'string' &&
        typeof wallet.name === 'string';

    if (!baseValid) {
        return false;
    }

    // Single-address wallets omit hd (or set hd: false)
    if (wallet.hd !== true) {
        return true;
    }

    // HD wallets must persist next unused indices and account number
    // Number.isInteger already rejects non-numbers
    return (
        Number.isInteger(wallet.accountNumber) &&
        wallet.accountNumber >= 0 &&
        Number.isInteger(wallet.receiveIndex) &&
        wallet.receiveIndex >= 0 &&
        Number.isInteger(wallet.changeIndex) &&
        wallet.changeIndex >= 0
    );
};

/**
 * Validate a token send or burn qty
 * @param amount decimalized token string of send or burn amount, from user input, e.g. 100.123
 * @param tokenBalance decimalized token string, e.g. 100.123
 * @param decimals 0, 1, 2, 3, 4, 5, 6, 7, 8, or 9
 * @param isAlp
 */
export const isValidTokenSendOrBurnAmount = (
    amount: string,
    tokenBalance: string,
    decimals: SlpDecimals,
    tokenProtocol: 'SLP' | 'ALP',
    userLocale = 'en-US',
): string | true => {
    if (typeof amount !== 'string') {
        return 'Amount must be a string';
    }
    if (amount === '') {
        return 'Amount is required';
    }
    const normalizedAmount = normalizeDecimalInput(amount, userLocale);
    if (normalizedAmount === '0') {
        return `Amount must be > 0`;
    }
    if (
        !STRINGIFIED_DECIMALIZED_REGEX.test(normalizedAmount) ||
        normalizedAmount.length === 0
    ) {
        return `Invalid amount format`;
    }
    // Note: we do not validate decimals, as this is coming from token cache, which is coming from chronik
    // The user is not inputting decimals

    // Amount must be <= balance
    const amountBN = new BigNumber(normalizedAmount);
    // Returns 1 if greater, -1 if less, 0 if the same, null if n/a
    if (amountBN.gt(tokenBalance)) {
        return `Amount ${normalizedAmount} exceeds balance of ${tokenBalance}`;
    }

    const maxQty = getMaxDecimalizedQty(decimals, tokenProtocol);

    if (amountBN.gt(maxQty)) {
        return `Amount ${normalizedAmount} exceeds max supported qty for this token in one tx (${maxQty})`;
    }

    if (normalizedAmount.includes('.')) {
        if (normalizedAmount.split('.')[1].length > decimals) {
            if (decimals === 0) {
                return `This token does not support decimal places`;
            }
            return `Max ${decimals} decimal place${decimals === 1 ? '' : 's'}`;
        }
    }
    return true;
};

/**
 * Validate a token mint qty
 * Same as isValidTokenSendOrBurnAmount except we do not care about baalnce
 * @param amount decimalized token string of mint amount, from user input, e.g. 100.123
 * @param decimals 0, 1, 2, 3, 4, 5, 6, 7, 8, or 9
 */
export const isValidTokenMintAmount = (
    amount: string,
    decimals: SlpDecimals,
    tokenProtocol: 'SLP' | 'ALP' = 'SLP',
    userLocale = 'en-US',
): string | true => {
    if (typeof amount !== 'string') {
        return 'Amount must be a string';
    }
    if (amount === '') {
        return 'Amount is required';
    }
    const normalizedAmount = normalizeDecimalInput(amount, userLocale);
    if (normalizedAmount === '0') {
        return `Amount must be > 0`;
    }
    if (
        !STRINGIFIED_DECIMALIZED_REGEX.test(normalizedAmount) ||
        normalizedAmount.length === 0
    ) {
        return `Invalid amount format`;
    }
    // Note: we do not validate decimals, as this is coming from token cache, which is coming from chronik
    // The user is not inputting decimals

    if (normalizedAmount.includes('.')) {
        if (normalizedAmount.split('.')[1].length > decimals) {
            if (decimals === 0) {
                return `This token does not support decimal places`;
            }
            return `Max ${decimals} decimal place${decimals === 1 ? '' : 's'}`;
        }
    }
    // Amount must be <= 0xffffffffffffffff in token satoshis for this token decimals
    const amountBN = new BigNumber(normalizedAmount);
    // Returns 1 if greater, -1 if less, 0 if the same, null if n/a
    const maxMintAmount = getMaxDecimalizedQty(decimals, tokenProtocol);
    if (amountBN.gt(maxMintAmount)) {
        return `Amount ${normalizedAmount} exceeds max mint amount for this token (${maxMintAmount})`;
    }

    return true;
};

/**
 * Determine if a new contact name is valid (same rule as renaming a contact)
 * The contact name must be <= 24 characters
 * The contact name must not already exist in contacts
 * @param name
 * @param contacts array of cashtab contact objects, with key 'name'
 */
export const getContactNameError = (
    name: string,
    contacts: CashtabContact[],
): false | string => {
    if (name === '') {
        return 'Please enter a contact name';
    }
    if (name.length > appConfig.localStorageMaxCharacters) {
        return `Contact names cannot be longer than ${appConfig.localStorageMaxCharacters} characters`;
    }
    for (const contact of contacts) {
        if (contact.name === name) {
            return `“${name}” already exists in contacts`;
        }
    }
    return false;
};

/**
 * True for the native list-price unit. Mainnet labels it XEC and testnet
 * labels it tXEC. Both are XEC amounts, not fiat.
 */
const isNativeXecListPrice = (selectedCurrency: string): boolean =>
    selectedCurrency === 'XEC' || selectedCurrency === 'tXEC';

/**
 * Whether an XEC/fiat rate can convert a list price.
 * Testnet stores 0 because it does not fetch a fiat rate; that is not usable.
 * @param fiatPrice XEC price in the selected fiat currency, or null when unknown
 */
export const hasUsableFiatPrice = (
    fiatPrice: null | number,
): fiatPrice is number =>
    typeof fiatPrice === 'number' &&
    Number.isFinite(fiatPrice) &&
    fiatPrice > 0;

/**
 * Validation for a user-input price for listing an NFT, in XEC or fiat
 * @param xecListPrice user input list price of an NFT in XEC or fiat
 * @param selectedCurrency e.g. XEC, tXEC, USD (comes from Select dropdown)
 * @param fiatPrice price of XEC in selectedCurrency
 */
export const getXecListPriceError = (
    xecListPrice: string,
    selectedCurrency: string,
    fiatPrice: null | number,
    userLocale = 'en-US',
): false | string => {
    if (xecListPrice === '') {
        return 'List price is required.';
    }
    if (
        !isNativeXecListPrice(selectedCurrency) &&
        !hasUsableFiatPrice(fiatPrice)
    ) {
        // The list form also switches back to the native ticker when the rate
        // is missing. Return an error instead of dividing by 0 or null, which
        // throws out of the input handler (BigInt(Infinity) on testnet).
        return `Cannot input price in ${selectedCurrency} while fiat price is unavailable.`;
    }
    const normalizedPrice = normalizeDecimalInput(xecListPrice, userLocale);
    if (!STRINGIFIED_DECIMALIZED_REGEX.test(normalizedPrice)) {
        // Must be a number (can't necessarily rely on Number input field to validate this)
        return 'List price must be a number greater than 5.46 XEC.';
    }
    if (normalizedPrice.includes('.')) {
        if (normalizedPrice.split('.')[1].length > appConfig.cashDecimals) {
            return `List price supports up to ${appConfig.cashDecimals} decimal places.`;
        }
    }
    const priceSatoshis = isNativeXecListPrice(selectedCurrency)
        ? toSatoshis(Number(normalizedPrice))
        : toSatoshis(
              parseFloat(
                  (parseFloat(normalizedPrice) / (fiatPrice as number)).toFixed(
                      2,
                  ),
              ),
          );
    if (priceSatoshis < appConfig.dustSats) {
        // We cannot enforce an output to have less than dust satoshis
        return 'List price cannot be less than dust (5.46 XEC).';
    }

    // If we get here, there is no error in the XEC list price for this NFT
    return false;
};

/**
 * Validation for a user-input price for listing a token in an Agora Partial offer, in XEC or fiat
 * Unlike NFTs, agora partial offers are priced in nanosatoshis per token satoshi
 * So, we can have much lower prices
 * However we still must prevent prices that are "too low", i.e. less than 1 nanosatoshi per token
 * satoshi, or prices where the min buy would be less than dust (546 satoshis)
 * @param xecListPrice user input list price of a token in XEC or fiat
 * @param selectedCurrency e.g. XEC, tXEC, USD (comes from Select dropdown)
 * @param fiatPrice price of XEC in selectedCurrency
 * @param tokenDecimals
 */
export const NANOSAT_DECIMALS = 11;
export const getAgoraPartialListPriceError = (
    xecListPrice: string,
    selectedCurrency: string,
    fiatPrice: null | number,
    tokenDecimals: SlpDecimals,
    userLocale = 'en-US',
): false | string => {
    if (xecListPrice === '') {
        return 'List price is required.';
    }
    if (
        !isNativeXecListPrice(selectedCurrency) &&
        !hasUsableFiatPrice(fiatPrice)
    ) {
        // The list form also switches back to the native ticker when the rate
        // is missing. Return an error instead of dividing by 0 or null, which
        // throws out of the input handler (BigInt(Infinity) on testnet).
        return `Cannot input price in ${selectedCurrency} while fiat price is unavailable.`;
    }
    const normalizedPrice = normalizeDecimalInput(xecListPrice, userLocale);
    if (!STRINGIFIED_DECIMALIZED_REGEX.test(normalizedPrice)) {
        // Must be a number (can't necessarily rely on Number input field to validate this)
        return 'List price must be a number';
    }
    if (normalizedPrice.includes('.')) {
        // We can't support prices lower than 1 nanosatoshi per token satoshi
        // In practice, if the token has more than 1 decimal place,
        // Any amoutn lower than 1 nanosatoshi will be much lower than 1 nanosatoshi per token satoshi
        if (normalizedPrice.split('.')[1].length > NANOSAT_DECIMALS) {
            return `List price supports up to ${NANOSAT_DECIMALS} decimal places.`;
        }
    }

    // Get the price in XEC. tXEC is the testnet label for the same unit.
    const priceXec = isNativeXecListPrice(selectedCurrency)
        ? new BigNumber(normalizedPrice)
        : new BigNumber(
              new BigNumber(normalizedPrice)
                  .div(fiatPrice as number)
                  .toFixed(NANOSAT_DECIMALS),
          );

    // Get the price in nanosats per token satoshi
    // this is the unit agora takes, 1 nanosat per 1 tokens at is the min
    const priceNanoSatsPerDecimalizedToken = xecToNanoSatoshis(priceXec);

    if (
        priceNanoSatsPerDecimalizedToken < BigInt(Math.pow(10, tokenDecimals))
    ) {
        return 'Price cannot be lower than 1 nanosatoshi per 1 token satoshi';
    }

    // If we get here, there is no error in the XEC list price for this NFT
    return false;
};

/**
 * Error handling for user input of agora min buy amount
 * Note that Cashtab will auto-populate this amount with the actual
 * minimum when the user inputs a list price, and that this field is
 * disabled before the user inputs a list price
 * The validation here depends on many things, as you see in the params
 *
 * - min accept amount must be less than or equal to total offered tokens
 * - unless the min is the full amount, it must be at most half the offer,
 *   so a buyer can take the minimum and still leave a buyable remainder
 * - normal token output rules covered by isValidTokenSendOrBurnAmount
 * - qty must be such that the total cost of a min buy is at least dust (546 sats)
 *
 */
export const getAgoraMinBuyError = (
    xecListPrice: string,
    selectedCurrency: string,
    fiatPrice: null | number,
    minBuyTokenQty: string,
    offeredTokenQty: string,
    tokenDecimals: SlpDecimals,
    tokenProtocol: 'ALP' | 'SLP',
    tokenBalance: string,
    userLocale: string,
) => {
    const normalizedMinBuy = normalizeDecimalInput(minBuyTokenQty, userLocale);
    const normalizedOfferedQty = normalizeDecimalInput(
        offeredTokenQty,
        userLocale,
    );
    const normalizedListPrice = normalizeDecimalInput(xecListPrice, userLocale);

    if (new BigNumber(normalizedMinBuy).gt(normalizedOfferedQty)) {
        return 'The min buy must be less than or equal to the offered quantity';
    }

    // Next, make sure the qty is valid for this token
    const isValidAmountOrErrorMsg = isValidTokenSendOrBurnAmount(
        minBuyTokenQty,
        tokenBalance,
        tokenDecimals,
        tokenProtocol,
        userLocale,
    );

    if (typeof isValidAmountOrErrorMsg === 'string') {
        // If not, this is the validation error
        return isValidAmountOrErrorMsg;
    }

    // A partial take has to leave at least the minimum behind, so the
    // minimum itself can be at most half the offer. Setting it equal to
    // the full amount is an all-or-nothing listing and is allowed.
    const offeredBn = new BigNumber(normalizedOfferedQty);
    const minBuyBn = new BigNumber(normalizedMinBuy);
    if (minBuyBn.lt(offeredBn)) {
        const maxPartialMin = offeredBn
            .div(2)
            .decimalPlaces(tokenDecimals, BigNumber.ROUND_DOWN);
        if (minBuyBn.gt(maxPartialMin)) {
            const renderedMax = decimalizedTokenQtyToLocaleFormat(
                maxPartialMin.toString(),
                userLocale,
            );
            return `Min buy can be at most ${renderedMax} (half the offer), or the full amount. A higher minimum leaves a remainder no one could buy.`;
        }
    }

    // If the qty is valid per the token specs, see if it is valid on price
    // We cannot list tokens if the price of a min buy is less than dust
    // Note that we "could" do this, but it would mean users are overpaying
    // Maintain accurate prices

    if (
        !isNativeXecListPrice(selectedCurrency) &&
        !hasUsableFiatPrice(fiatPrice)
    ) {
        return `Cannot input price in ${selectedCurrency} while fiat price is unavailable.`;
    }

    // Get the price in XEC. tXEC is the testnet label for the same unit.
    const priceXec = isNativeXecListPrice(selectedCurrency)
        ? new BigNumber(normalizedListPrice)
        : new BigNumber(
              new BigNumber(normalizedListPrice)
                  .div(fiatPrice as number)
                  .toFixed(NANOSAT_DECIMALS),
          );

    // Get the total price of the min buy amount
    const priceXecMinBuy = priceXec.times(new BigNumber(normalizedMinBuy));

    if (priceXecMinBuy.lt(toXec(appConfig.dustSats))) {
        // Determine what the min buy must be
        const requiredMinBuyTokenQty = new BigNumber(toXec(appConfig.dustSats))
            .div(priceXec)
            .decimalPlaces(tokenDecimals, BigNumber.ROUND_UP);

        const renderedMinBuyTokenQty = decimalizedTokenQtyToLocaleFormat(
            requiredMinBuyTokenQty.toString(),
            userLocale,
        );

        // We cannot enforce an output to have less than dust satoshis
        return `Total cost of minimum buy below dust. Min offered qty must be at least ${renderedMinBuyTokenQty}.`;
    }
    return false;
};

export const getAgoraPartialAcceptTokenQtyError = (
    takeTokenDecimalizedQty: string,
    decimalizedTokenQtyMin: string,
    decimalizedTokenQtyMax: string,
    decimals: SlpDecimals,
    userLocale: string,
): false | string => {
    // Since we are not relying on the slider to set discrete amounts, and the user can input anything
    // We must validate user input
    if (typeof takeTokenDecimalizedQty !== 'string') {
        // Should never happen
        return 'Amount must be a string';
    }
    if (takeTokenDecimalizedQty === '') {
        return 'Select a buy amount';
    }
    const normalizedQty = normalizeDecimalInput(
        takeTokenDecimalizedQty,
        userLocale,
    );
    if (new BigNumber(normalizedQty).lt(decimalizedTokenQtyMin)) {
        return `Must purchase at least ${decimalizedTokenQtyToLocaleFormat(
            decimalizedTokenQtyMin,
            userLocale,
        )} to accept this offer`;
    }
    if (
        !STRINGIFIED_DECIMALIZED_REGEX.test(normalizedQty) ||
        normalizedQty.length === 0
    ) {
        return `Invalid amount format`;
    }
    if (normalizedQty.includes('.')) {
        if (normalizedQty.split('.')[1].length > decimals) {
            if (decimals === 0) {
                return `This token does not support decimal places`;
            }
            return `Max ${decimals} decimal place${decimals === 1 ? '' : 's'}`;
        }
    }

    /**
     * 2 potential problems
     *
     * 1 - the minimum amount left may cost less than 5.46 XEC, or dust
     *     such a tx would be impossible to accept
     *
     * 2 - the minimum amount left may be less than the minAcceptedTokens of this offer
     *     In this case, ecash-agora will create a partial with a total amount of less
     *     than the min accepted offer, which would itself be unacceptable
     *
     * ecash-agora has validation preventing both cases. But the agora protocol does not
     * necessarily prevent this from happening.
     *
     * Even if the case were handled by ecash-agora, it is still a good practice to validate this input
     * in the frontend, so the user knows why such a qty cannot be accepted
     *
     * For now, Cashtab already handles 1 -- as the minAcceptedToken amount is validated such that
     * it must cost at least dust
     *
     * So, in Cashtab, we only test for case 2 here
     */

    const threshold = new BigNumber(decimalizedTokenQtyMax).minus(
        decimalizedTokenQtyMin,
    );
    if (
        new BigNumber(normalizedQty).gt(threshold) &&
        new BigNumber(normalizedQty).lt(decimalizedTokenQtyMax)
    ) {
        // Taking this much leaves a remainder below the offer minimum, so
        // no one could buy what is left. When that ceiling is itself below
        // the minimum, no partial take is possible.
        const formattedMin = decimalizedTokenQtyToLocaleFormat(
            decimalizedTokenQtyMin,
            userLocale,
        );
        if (threshold.lt(decimalizedTokenQtyMin)) {
            return `Taking this leaves less than the minimum (${formattedMin}), which no one could buy. Only the full offer can be accepted.`;
        }
        return `Taking this leaves less than the minimum (${formattedMin}), which no one could buy. Take ${decimalizedTokenQtyToLocaleFormat(
            threshold.toString(),
            userLocale,
        )} or less, or the full offer.`;
    }
    return false;
};

/**
 * Validate a user-entered string to be included in a bip21
 * receive string
 *
 * - Must be > 0
 * - Must match specified decimals
 *
 * Can be used for XEC or decimal amounts
 *
 */
export const getReceiveAmountError = (
    amount: string,
    decimals: number,
    isXec = false,
    userLocale = 'en-US',
): string | false => {
    if (typeof amount !== 'string') {
        return 'Amount must be a string';
    }
    // Allow empty amounts for tokens (not XEC) - user can input amount on send screen
    // Per bip21, token_decimalized_qty is optional in the query string
    if (amount === '' && !isXec) {
        return false;
    }
    const normalizedAmount = normalizeDecimalInput(amount, userLocale);
    if (normalizedAmount === '0') {
        return `Amount must be > 0`;
    }
    if (
        (!STRINGIFIED_DECIMALIZED_REGEX.test(normalizedAmount) ||
            normalizedAmount.length === 0) &&
        amount !== ''
    ) {
        return `Invalid amount format`;
    }

    if (normalizedAmount.includes('.')) {
        if (normalizedAmount.split('.')[1].length > decimals) {
            if (isXec) {
                return `Max ${decimals} decimal places`;
            }
            if (decimals === 0) {
                return `This token does not support decimal places`;
            }
            return `Max ${decimals} decimal place${decimals === 1 ? '' : 's'}`;
        }
    }

    if (
        isXec &&
        parseFloat(normalizedAmount) < Number(DEFAULT_DUST_SATS) / 100
    ) {
        return `Minimum 5.46 XEC`;
    }
    return false;
};
