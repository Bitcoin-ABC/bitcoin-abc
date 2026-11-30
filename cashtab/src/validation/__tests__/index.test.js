// Copyright (c) 2024 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import {
    isValidTokenName,
    isValidTokenTicker,
    isValidTokenDecimals,
    getTokenDocumentUrlError,
    isValidCashtabSettings,
    isValidXecSendAmount,
    isValidTokenId,
    isValidXecAirdrop,
    isValidAirdropExclusionArray,
    isValidContactList,
    migrateLegacyCashtabSettings,
    isValidCashtabCache,
    validateMnemonic,
    isProbablyNotAScam,
    isValidMultiSendUserInput,
    isValidTokenMultiSendUserInput,
    shouldSendXecBeDisabled,
    parseAddressInput,
    isValidStoredCashtabWallet,
    isValidTokenSendOrBurnAmount,
    isValidTokenMintAmount,
    getOpReturnRawError,
    getEmppRawError,
    getCombinedAlpOpReturnError,
    getInputDataRawError,
    getFirmaPushError,
    nodeWillAcceptOpReturnRaw,
    getContactNameError,
    getContactAddressError,
    getWalletNameError,
    TOKEN_DOCUMENT_URL_MAX_CHARACTERS,
    getXecListPriceError,
    getAgoraPartialListPriceError,
    getAgoraPartialAcceptTokenQtyError,
    getAgoraMinBuyError,
    getReceiveAmountError,
} from 'validation';
import {
    validXecAirdropExclusionList,
    invalidXecAirdropExclusionList,
    invalidXecAirdropExclusionListPrefixless,
} from 'validation/fixtures/mocks';
import vectors from 'validation/fixtures/vectors';
import appConfig from 'config/app';

describe('Cashtab validation functions', () => {
    it(`validateMnemonic() returns true for a valid mnemonic`, () => {
        const mnemonic =
            'labor tail bulb distance estate collect lecture into smile differ yard legal';
        expect(validateMnemonic(mnemonic)).toBe(true);
    });
    it(`validateMnemonic() returns false for an invalid mnemonic`, () => {
        const mnemonic =
            'labor tail bulb not valid collect lecture into smile differ yard legal';
        expect(validateMnemonic(mnemonic)).toBe(false);
    });
    it(`validateMnemonic() returns false for an empty string mnemonic`, () => {
        const mnemonic = '';
        expect(validateMnemonic(mnemonic)).toBe(false);
    });
    it(`Accepts a valid ${appConfig.tokenTicker} token name`, () => {
        expect(isValidTokenName('Valid token name')).toBe(true);
    });
    it(`Accepts a valid ${appConfig.tokenTicker} token name that is a stringified number`, () => {
        expect(isValidTokenName('123456789')).toBe(true);
    });
    it(`Rejects ${appConfig.tokenTicker} token name if longer than 68 characters`, () => {
        expect(
            isValidTokenName(
                'This token name is not valid because it is longer than 68 characters which is really pretty long for a token name when you think about it and all',
            ),
        ).toBe(false);
    });
    it(`Rejects ${appConfig.tokenTicker} token name if empty string`, () => {
        expect(isValidTokenName('')).toBe(false);
    });
    it(`Accepts a 4-char ${appConfig.tokenTicker} token ticker`, () => {
        expect(isValidTokenTicker('DOGG')).toBe(true);
    });
    it(`Accepts a 12-char ${appConfig.tokenTicker} token ticker`, () => {
        expect(isValidTokenTicker('123456789123')).toBe(true);
    });
    it(`Rejects ${appConfig.tokenTicker} token ticker if empty string`, () => {
        expect(isValidTokenTicker('')).toBe(false);
    });
    it(`Rejects ${appConfig.tokenTicker} token ticker if > 12 chars`, () => {
        expect(isValidTokenTicker('1234567891234')).toBe(false);
    });
    it(`Accepts tokenDecimals if zero`, () => {
        expect(isValidTokenDecimals('0')).toBe(true);
    });
    it(`Accepts tokenDecimals if between 0 and 9 inclusive`, () => {
        expect(isValidTokenDecimals('9')).toBe(true);
    });
    it(`Rejects tokenDecimals if empty string`, () => {
        expect(isValidTokenDecimals('')).toBe(false);
    });
    it(`Rejects tokenDecimals if non-integer`, () => {
        expect(isValidTokenDecimals('1.7')).toBe(false);
    });
    it(`No error for a valid ${appConfig.tokenTicker} token document URL`, () => {
        expect(getTokenDocumentUrlError('cashtabapp.com')).toBe(false);
    });
    it(`No error for a valid ${appConfig.tokenTicker} token document URL including special URL characters`, () => {
        expect(getTokenDocumentUrlError('https://cashtabapp.com/')).toBe(false);
    });
    it(`No error for a blank string as a valid ${appConfig.tokenTicker} token document URL`, () => {
        expect(getTokenDocumentUrlError('')).toBe(false);
    });
    it(`Expected error for valid url longer than 68 characters`, () => {
        expect(
            getTokenDocumentUrlError(
                'http://www.ThisTokenDocumentUrlIsActuallyMuchMuchMuchMuchMuchMuchMuchMuchMuchMuchMuchMuchMuchMuchMuchMuchMuchMuchTooLong.com/',
            ),
        ).toBe(
            `URL must be less than ${TOKEN_DOCUMENT_URL_MAX_CHARACTERS} characters.`,
        );
    });
    it(`No error for a domain input with https protocol as ${appConfig.tokenTicker} token document URL`, () => {
        expect(getTokenDocumentUrlError('https://google.com')).toBe(false);
    });
    it(`No error for a domain input with http protocol as ${appConfig.tokenTicker} token document URL`, () => {
        expect(getTokenDocumentUrlError('http://test.com')).toBe(false);
    });
    it(`No error for a domain input with a primary and secondary top level domain as ${appConfig.tokenTicker} token document URL`, () => {
        expect(getTokenDocumentUrlError('http://test.co.uk')).toBe(false);
    });
    it(`No error for a domain input with just a subdomain as ${appConfig.tokenTicker} token document URL`, () => {
        expect(getTokenDocumentUrlError('www.test.co.uk')).toBe(false);
    });
    it(`Expected error for a domain input with no top level domain, protocol or subdomain  ${appConfig.tokenTicker} token document URL`, () => {
        expect(getTokenDocumentUrlError('mywebsite')).toBe('Invalid URL');
    });
    it(`Accepts a common wikipedia URL convention (underscore and parenthesis)`, () => {
        expect(
            getTokenDocumentUrlError(
                'https://en.wikipedia.org/wiki/Tai-Pan_(novel)',
            ),
        ).toBe(false);
    });
    it(`Expected error for a domain input as numbers ${appConfig.tokenTicker} token document URL`, () => {
        expect(getTokenDocumentUrlError(12345)).toBe('Invalid URL');
    });
    it(`isValidTokenId accepts valid token ID that is 64 chars in length`, () => {
        const testValidTokenId =
            '1c6c9c64d70b285befe733f175d0f384538576876bd280b10587df81279d3f5e';
        expect(isValidTokenId(testValidTokenId)).toBe(true);
    });
    it(`isValidTokenId rejects a token ID that is less than 64 chars in length`, () => {
        const testValidTokenId = '111111thisisaninvalidtokenid';
        expect(isValidTokenId(testValidTokenId)).toBe(false);
    });
    it(`isValidTokenId rejects a token ID that is more than 64 chars in length`, () => {
        const testValidTokenId =
            '111111111c6c9c64d70b285befe733f175d0f384538576876bd280b10587df81279d3f5e';
        expect(isValidTokenId(testValidTokenId)).toBe(false);
    });
    it(`isValidTokenId rejects a token ID number that is 64 digits in length`, () => {
        // eslint-disable-next-line no-loss-of-precision
        const testValidTokenId = 8912345678912345678912345678912345678912345678912345678912345679;
        expect(isValidTokenId(testValidTokenId)).toBe(false);
    });
    it(`isValidTokenId rejects null`, () => {
        const testValidTokenId = null;
        expect(isValidTokenId(testValidTokenId)).toBe(false);
    });
    it(`isValidTokenId rejects undefined`, () => {
        const testValidTokenId = undefined;
        expect(isValidTokenId(testValidTokenId)).toBe(false);
    });
    it(`isValidTokenId rejects empty string`, () => {
        const testValidTokenId = '';
        expect(isValidTokenId(testValidTokenId)).toBe(false);
    });
    it(`isValidTokenId rejects special character input`, () => {
        const testValidTokenId = '^&$%@&^$@&%$!';
        expect(isValidTokenId(testValidTokenId)).toBe(false);
    });
    it(`isValidTokenId rejects non-alphanumeric input`, () => {
        const testValidTokenId = 99999999999;
        expect(isValidTokenId(testValidTokenId)).toBe(false);
    });
    it(`isValidXecAirdrop accepts valid Total Airdrop Amount`, () => {
        const testAirdropTotal = '1000000';
        expect(isValidXecAirdrop(testAirdropTotal)).toBe(true);
    });
    it(`isValidXecAirdrop rejects null`, () => {
        const testAirdropTotal = null;
        expect(isValidXecAirdrop(testAirdropTotal)).toBe(false);
    });
    it(`isValidXecAirdrop rejects undefined`, () => {
        const testAirdropTotal = undefined;
        expect(isValidXecAirdrop(testAirdropTotal)).toBe(false);
    });
    it(`isValidXecAirdrop rejects empty string`, () => {
        const testAirdropTotal = '';
        expect(isValidXecAirdrop(testAirdropTotal)).toBe(false);
    });
    it(`isValidTokenId rejects an alphanumeric input`, () => {
        const testAirdropTotal = 'a73hsyujs3737';
        expect(isValidXecAirdrop(testAirdropTotal)).toBe(false);
    });
    it(`isValidTokenId rejects a number !> 0 in string format`, () => {
        const testAirdropTotal = '0';
        expect(isValidXecAirdrop(testAirdropTotal)).toBe(false);
    });
    it(`isValidAirdropExclusionArray accepts a valid airdrop exclusion list`, () => {
        expect(isValidAirdropExclusionArray(validXecAirdropExclusionList)).toBe(
            true,
        );
    });
    it(`isValidAirdropExclusionArray rejects an invalid airdrop exclusion list`, () => {
        expect(
            isValidAirdropExclusionArray(invalidXecAirdropExclusionList),
        ).toBe(false);
    });
    it(`isValidAirdropExclusionArray rejects a list of addresses if any are not prefixed`, () => {
        expect(
            isValidAirdropExclusionArray(
                invalidXecAirdropExclusionListPrefixless,
            ),
        ).toBe(false);
    });
    it(`isValidAirdropExclusionArray rejects an empty airdrop exclusion list`, () => {
        expect(isValidAirdropExclusionArray([])).toBe(false);
    });
    it(`isValidAirdropExclusionArray rejects a null airdrop exclusion list`, () => {
        expect(isValidAirdropExclusionArray(null)).toBe(false);
    });
    it(`isProbablyNotAScam prevents new genesis tx of "XECX" as token ticker`, () => {
        expect(isProbablyNotAScam('XECX')).toBe(false);
    });
    it(`isProbablyNotAScam prevents new genesis tx of "Staked XEC" as token name`, () => {
        expect(isProbablyNotAScam('Staked XEC')).toBe(false);
    });
    it(`isProbablyNotAScam prevents new genesis tx of "FIRMA" as token ticker`, () => {
        expect(isProbablyNotAScam('FIRMA')).toBe(false);
    });
    it(`isProbablyNotAScam prevents new genesis tx of "Firma" as token name`, () => {
        expect(isProbablyNotAScam('Firma')).toBe(false);
    });
    it(`isProbablyNotAScam prevents new genesis tx of "MUSD" as token ticker`, () => {
        expect(isProbablyNotAScam('MUSD')).toBe(false);
    });
    it(`isProbablyNotAScam prevents new genesis tx of "Marianas U.S. Dollar" as token name`, () => {
        expect(isProbablyNotAScam('Marianas U.S. Dollar')).toBe(false);
    });
    it(`isProbablyNotAScam recognizes "bitcoin" is probably a scam token name`, () => {
        expect(isProbablyNotAScam('bitcoin')).toBe(false);
    });
    it(`isProbablyNotAScam recognizes "ebitcoin" is probably a scam token name`, () => {
        expect(isProbablyNotAScam('ebitcoin')).toBe(false);
    });
    it(`isProbablyNotAScam recognizes "Lido Staked Ether", from coingeckoTop500Names, is probably a scam token name`, () => {
        expect(isProbablyNotAScam('Lido Staked Ether')).toBe(false);
    });
    it(`isProbablyNotAScam recognizes 'matic-network', from coingeckoTop500Ids, is probably a scam token name`, () => {
        expect(isProbablyNotAScam('matic-network')).toBe(false);
    });
    it(`isProbablyNotAScam recognizes 'Australian Dollar', from Cashtab supported fiat currencies, is probably a scam token name`, () => {
        expect(isProbablyNotAScam('Australian Dollar')).toBe(false);
    });
    it(`isProbablyNotAScam recognizes 'ebtc', from bannedTickers, is probably a scam token name`, () => {
        expect(isProbablyNotAScam('ebtc')).toBe(false);
    });
    it(`isProbablyNotAScam recognizes 'gbp', from bannedTickers, is probably a scam`, () => {
        expect(isProbablyNotAScam('gbp')).toBe(false);
    });
    it(`isProbablyNotAScam recognizes 'Hong Kong Dollar', from fiatNames, is probably a scam`, () => {
        expect(isProbablyNotAScam('gbp')).toBe(false);
    });
    it(`isProbablyNotAScam recognizes '₪', from fiat symbols, is probably a scam`, () => {
        expect(isProbablyNotAScam('₪')).toBe(false);
    });
    it(`isProbablyNotAScam recognizes an ordinary token name as acceptable`, () => {
        expect(isProbablyNotAScam('just a normal token name')).toBe(true);
    });
    it(`isProbablyNotAScam accepts a token name with fragments of banned potential scam names`, () => {
        expect(
            isProbablyNotAScam(
                'This token is not Ethereum or bitcoin or USD $',
            ),
        ).toBe(true);
    });
    describe('Determining whether Send button should be disabled on SendXec screen', () => {
        const { expectedReturns } = vectors.shouldSendXecBeDisabled;

        // Successfully created targetOutputs
        expectedReturns.forEach(expectedReturn => {
            const {
                description,
                formData,
                balanceSats,
                apiError,
                sendAmountError,
                sendAddressError,
                multiSendAddressError,
                sendWithCashtabMsg,
                cashtabMsgError,
                sendWithOpReturnRaw,
                opReturnRawError,
                inputDataRawError = false,
                priceApiError,
                isOneToManyXECSend,
                sendDisabled,
            } = expectedReturn;
            it(`shouldSendXecBeDisabled: ${description}`, () => {
                expect(
                    shouldSendXecBeDisabled(
                        formData,
                        balanceSats,
                        apiError,
                        sendAmountError,
                        sendAddressError,
                        multiSendAddressError,
                        sendWithCashtabMsg,
                        cashtabMsgError,
                        sendWithOpReturnRaw,
                        opReturnRawError,
                        inputDataRawError,
                        priceApiError,
                        isOneToManyXECSend,
                    ),
                ).toBe(sendDisabled);
            });
        });
    });
    describe('Parses user input address strings with parseAddressInput', () => {
        const { expectedReturns } = vectors.parseAddressInput;

        // Successfully created targetOutputs
        expectedReturns.forEach(expectedReturn => {
            const {
                description,
                addressInput,
                balanceSats,
                userLocale,
                parsedAddressInput,
            } = expectedReturn;
            it(`parseAddressInput: ${description}`, () => {
                expect(
                    parseAddressInput(addressInput, balanceSats, userLocale),
                ).toStrictEqual(parsedAddressInput);
            });
        });
    });
    describe('Validating Cashtab Contact Lists', () => {
        const { expectedReturns } = vectors.isValidContactList;
        expectedReturns.forEach(expectedReturn => {
            const { description, contactList, isValid } = expectedReturn;
            it(`isValidContactList: ${description}`, () => {
                expect(isValidContactList(contactList)).toBe(isValid);
            });
        });
    });
    describe('Appropriately migrates users with legacy settings', () => {
        const { expectedReturns } = vectors.migrateLegacyCashtabSettings;
        expectedReturns.forEach(expectedReturn => {
            const { description, legacySettings, migratedSettings } =
                expectedReturn;
            it(`migrateLegacyCashtabSettings: ${description}`, () => {
                expect(migrateLegacyCashtabSettings(legacySettings)).toEqual(
                    migratedSettings,
                );
            });
        });
    });
    describe('Determines if the user has valid cashtab settings', () => {
        const { expectedReturns } = vectors.isValidCashtabSettings;
        expectedReturns.forEach(expectedReturn => {
            const { description, settings, isValid } = expectedReturn;
            it(`isValidCashtabSettings: ${description}`, () => {
                expect(isValidCashtabSettings(settings)).toBe(isValid);
            });
        });
    });
    describe('Determines if cashtabCache is valid or invalid', () => {
        const { expectedReturns } = vectors.isValidCashtabCache;
        expectedReturns.forEach(expectedReturn => {
            const { description, cashtabCache, isValid } = expectedReturn;
            it(`isValidCashtabCache: ${description}`, () => {
                expect(isValidCashtabCache(cashtabCache)).toBe(isValid);
            });
        });
    });
    describe('Determines if a cashtab wallet is valid or invalid', () => {
        const { expectedReturns } = vectors.isValidStoredCashtabWallet;
        expectedReturns.forEach(expectedReturn => {
            const { description, wallet, returned } = expectedReturn;
            it(`isValidStoredCashtabWallet: ${description}`, () => {
                expect(isValidStoredCashtabWallet(wallet)).toBe(returned);
            });
        });
    });
    describe('Determines if a user input send amount is valid', () => {
        const { expectedReturns } = vectors.isValidXecSendAmount;
        expectedReturns.forEach(expectedReturn => {
            const {
                description,
                sendAmount,
                balanceSats,
                userLocale,
                selectedCurrency,
                fiatPrice,
                wireFormat,
                returned,
            } = expectedReturn;
            it(`isValidXecSendAmount: ${description}`, () => {
                expect(
                    isValidXecSendAmount(
                        sendAmount,
                        balanceSats,
                        userLocale,
                        selectedCurrency,
                        fiatPrice,
                        wireFormat,
                    ),
                ).toBe(returned);
            });
        });
    });
    describe('Determines if a user input multi-send CSV is valid', () => {
        const { expectedReturns } = vectors.isValidMultiSendUserInput;
        expectedReturns.forEach(expectedReturn => {
            const {
                description,
                userMultisendInput,
                balanceSats,
                userLocale,
                returned,
            } = expectedReturn;
            it(`isValidMultiSendUserInput: ${description}`, () => {
                expect(
                    isValidMultiSendUserInput(
                        userMultisendInput,
                        balanceSats,
                        userLocale,
                    ),
                ).toBe(returned);
            });
        });
    });
    describe('Determines if a user input token multi-send CSV is valid', () => {
        const { expectedReturns } = vectors.isValidTokenMultiSendUserInput;
        expectedReturns.forEach(expectedReturn => {
            const {
                description,
                userMultisendInput,
                tokenBalance,
                decimals,
                tokenProtocol,
                userLocale,
                returned,
            } = expectedReturn;
            it(`isValidTokenMultiSendUserInput: ${description}`, () => {
                expect(
                    isValidTokenMultiSendUserInput(
                        userMultisendInput,
                        tokenBalance,
                        decimals,
                        tokenProtocol,
                        userLocale,
                    ),
                ).toBe(returned);
            });
        });
    });
    describe('Determines if a user input send or burn token amount is valid', () => {
        const { expectedReturns } = vectors.isValidTokenSendOrBurnAmount;
        expectedReturns.forEach(expectedReturn => {
            const {
                description,
                amount,
                tokenBalance,
                decimals,
                tokenProtocol,
                returned,
            } = expectedReturn;
            it(`isValidTokenSendOrBurnAmount: ${description}`, () => {
                expect(
                    isValidTokenSendOrBurnAmount(
                        amount,
                        tokenBalance,
                        decimals,
                        tokenProtocol,
                    ),
                ).toBe(returned);
            });
        });
    });
    describe('Determines if a user input token mint amount is valid', () => {
        const { expectedReturns } = vectors.isValidTokenMintAmount;
        expectedReturns.forEach(expectedReturn => {
            const { description, amount, decimals, tokenProtocol, returned } =
                expectedReturn;
            it(`isValidTokenMintAmount: ${description}`, () => {
                expect(
                    isValidTokenMintAmount(amount, decimals, tokenProtocol),
                ).toBe(returned);
            });
        });
    });
    describe('Can tell if a string is valid bip21 op_return_raw input, or why it is not', () => {
        const { expectedReturns } = vectors.getOpReturnRawError;
        expectedReturns.forEach(expectedReturn => {
            const { description, opReturnRaw, returned } = expectedReturn;
            it(`getOpReturnRawError: ${description}`, () => {
                expect(getOpReturnRawError(opReturnRaw)).toBe(returned);
            });
        });
    });
    describe('Can tell if a string is valid empp_raw input, or why it is not', () => {
        const { expectedReturns } = vectors.getEmppRawError;
        expectedReturns.forEach(expectedReturn => {
            const { description, emppRaw, returned, maxBytes } = expectedReturn;
            it(`getEmppRawError: ${description}`, () => {
                if (typeof maxBytes !== 'undefined') {
                    expect(getEmppRawError(emppRaw, maxBytes)).toBe(returned);
                } else {
                    expect(getEmppRawError(emppRaw)).toBe(returned);
                }
            });
        });
    });
    describe('Rejects a combined ALP OP_RETURN that exceeds the relay limit', () => {
        const address = 'ecash:qq9h6d0a5q65fgywv4ry64x04ep906mdku8f0gxfgx';
        const tokenId = '11'.repeat(32);
        const firma160 = 'ab'.repeat(160);
        const emppOverflow = 'cd'.repeat(20);
        const emppSmall = '01020304';

        it('getCombinedAlpOpReturnError flags firma plus empp_raw that exceed 223 bytes', () => {
            const error = getCombinedAlpOpReturnError(tokenId, 1, [
                firma160,
                emppOverflow,
            ]);
            expect(typeof error).toBe('string');
            expect(error).toMatch(/OP_RETURN/);
        });

        it('getCombinedAlpOpReturnError accepts a small empp_raw', () => {
            expect(
                getCombinedAlpOpReturnError(tokenId, 1, [
                    'deadbeef',
                    emppSmall,
                ]),
            ).toBe(false);
        });

        it('parseAddressInput surfaces the combined overflow on empp_raw', () => {
            const parsed = parseAddressInput(
                `${address}?token_id=${tokenId}&token_decimalized_qty=1&firma=${firma160}&empp_raw=${emppOverflow}`,
                0,
            );
            expect(typeof parsed.empp_raw.error).toBe('string');
            expect(parsed.empp_raw.error).toMatch(/OP_RETURN/);
            expect(parsed.firma.error).toBe(false);
        });

        it('parseAddressInput accepts an honest small empp_raw', () => {
            const parsed = parseAddressInput(
                `${address}?token_id=${tokenId}&token_decimalized_qty=1&firma=deadbeef&empp_raw=${emppSmall}`,
                0,
            );
            expect(parsed.empp_raw.error).toBe(false);
            expect(parsed.firma.error).toBe(false);
        });

        it('parseAddressInput does not count input_data_raw toward the OP_RETURN', () => {
            const inputData = 'ef'.repeat(100);
            // The estimate reserves a token-change output. firma160 plus that
            // reservation is 229 bytes. 144 hex chars keeps the ALP send at
            // 221, and the input_data_raw above would push it over 223 if it
            // were counted.
            const firmaNearLimit = 'ab'.repeat(144);
            const parsed = parseAddressInput(
                `${address}?token_id=${tokenId}&token_decimalized_qty=1&firma=${firmaNearLimit}&empp_raw=0102030405060708&input_data_raw=${inputData}`,
                0,
            );
            expect(parsed.empp_raw.error).toBe(false);
            expect(parsed.input_data_raw.error).toBe(false);
        });
    });
    describe('Can tell if a string is valid input_data_raw input, or why it is not', () => {
        const { expectedReturns } = vectors.getInputDataRawError;
        expectedReturns.forEach(expectedReturn => {
            const { description, inputDataRaw, returned, maxBytes } =
                expectedReturn;
            it(`getInputDataRawError: ${description}`, () => {
                if (typeof maxBytes !== 'undefined') {
                    expect(getInputDataRawError(inputDataRaw, maxBytes)).toBe(
                        returned,
                    );
                } else {
                    expect(getInputDataRawError(inputDataRaw)).toBe(returned);
                }
            });
        });
    });
    describe('Can tell if a string is valid bip21 firma input, or why it is not', () => {
        const { expectedReturns } = vectors.getFirmaPushError;
        expectedReturns.forEach(expectedReturn => {
            const { description, firmaPush, returned } = expectedReturn;
            it(`getFirmaPushError: ${description}`, () => {
                expect(getFirmaPushError(firmaPush)).toBe(returned);
            });
        });
    });
    describe('Validates OP_RETURN raw for eCash node broadcast', () => {
        const { expectedReturns } = vectors.nodeWillAcceptOpReturnRaw;
        expectedReturns.forEach(expectedReturn => {
            const { description, opReturnRaw, returned } = expectedReturn;
            it(`nodeWillAcceptOpReturnRaw: ${description}`, () => {
                expect(nodeWillAcceptOpReturnRaw(opReturnRaw)).toBe(returned);
            });
        });
    });
    describe('Gets error or false for contact name input', () => {
        const { expectedReturns } = vectors.getContactNameError;
        expectedReturns.forEach(expectedReturn => {
            const { description, name, contacts, returned } = expectedReturn;
            it(`getContactNameError: ${description}`, () => {
                expect(getContactNameError(name, contacts)).toBe(returned);
            });
        });
    });
    describe('Gets error or false for contact address input', () => {
        const { expectedReturns } = vectors.getContactAddressError;
        expectedReturns.forEach(expectedReturn => {
            const { description, address, contacts, returned } = expectedReturn;
            it(`getContactAddressError: ${description}`, () => {
                expect(getContactAddressError(address, contacts)).toBe(
                    returned,
                );
            });
        });
    });
    describe('Gets error or false for wallet name input', () => {
        const { expectedReturns } = vectors.getWalletNameError;
        expectedReturns.forEach(expectedReturn => {
            const { description, name, wallets, returned } = expectedReturn;
            it(`getWalletNameError: ${description}`, () => {
                expect(getWalletNameError(name, wallets)).toBe(returned);
            });
        });
    });
    describe('Gets error or false for list price input', () => {
        const { expectedReturns } = vectors.getXecListPriceError;
        expectedReturns.forEach(expectedReturn => {
            const {
                description,
                xecListPrice,
                selectedCurrency,
                fiatPrice,
                returned,
            } = expectedReturn;
            it(`getXecListPriceError: ${description}`, () => {
                expect(
                    getXecListPriceError(
                        xecListPrice,
                        selectedCurrency,
                        fiatPrice,
                    ),
                ).toBe(returned);
            });
        });
    });
    describe('Gets error or false for agora partial list price input', () => {
        const { expectedReturns } = vectors.getAgoraPartialListPriceError;
        expectedReturns.forEach(expectedReturn => {
            const {
                description,
                xecListPrice,
                selectedCurrency,
                fiatPrice,
                tokenDecimals,
                returned,
            } = expectedReturn;
            it(`getAgoraPartialListPriceError: ${description}`, () => {
                expect(
                    getAgoraPartialListPriceError(
                        xecListPrice,
                        selectedCurrency,
                        fiatPrice,
                        tokenDecimals,
                    ),
                ).toBe(returned);
            });
        });
    });
    describe('Gets error or false for agora partial qty select', () => {
        const { expectedReturns } = vectors.getAgoraPartialAcceptTokenQtyError;
        expectedReturns.forEach(expectedReturn => {
            const {
                description,
                takeTokenDecimalizedQty,
                decimalizedTokenQtyMin,
                decimalizedTokenQtyMax,
                decimals,
                userLocale,
                returned,
            } = expectedReturn;
            it(`getAgoraPartialAcceptTokenQtyError: ${description}`, () => {
                expect(
                    getAgoraPartialAcceptTokenQtyError(
                        takeTokenDecimalizedQty,
                        decimalizedTokenQtyMin,
                        decimalizedTokenQtyMax,
                        decimals,
                        userLocale,
                    ),
                ).toBe(returned);
            });
        });
    });
    describe('Gets error or false for min qty input', () => {
        const { expectedReturns } = vectors.getAgoraMinBuyError;
        expectedReturns.forEach(expectedReturn => {
            const {
                description,
                xecListPrice,
                selectedCurrency,
                fiatPrice,
                minBuyTokenQty,
                offeredTokenQty,
                tokenDecimals,
                tokenProtocol,
                tokenBalance,
                userLocale,
                returned,
            } = expectedReturn;
            it(`getAgoraMinBuyError: ${description}`, () => {
                expect(
                    getAgoraMinBuyError(
                        xecListPrice,
                        selectedCurrency,
                        fiatPrice,
                        minBuyTokenQty,
                        offeredTokenQty,
                        tokenDecimals,
                        tokenProtocol,
                        tokenBalance,
                        userLocale,
                    ),
                ).toBe(returned);
            });
        });
    });
    describe('Gets error for bip21 quantity input on Receive screen', () => {
        const { expectedReturns } = vectors.getReceiveAmountError;
        expectedReturns.forEach(expectedReturn => {
            const {
                description,
                amount,
                decimals,
                isXec,
                userLocale,
                returned,
            } = expectedReturn;
            it(`getReceiveAmountError: ${description}`, () => {
                expect(
                    getReceiveAmountError(amount, decimals, isXec, userLocale),
                ).toBe(returned);
            });
        });
    });
});
