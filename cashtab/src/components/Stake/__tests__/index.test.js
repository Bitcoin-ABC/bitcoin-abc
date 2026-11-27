// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import userEvent from '@testing-library/user-event';
import { when } from 'jest-when';
import 'fake-indexeddb/auto';
import localforage from 'localforage';
import {
    initializeCashtabStateForTests,
    clearLocalForage,
} from 'components/App/fixtures/helpers';
import CashtabTestWrapper from 'components/App/fixtures/CashtabTestWrapper';
import appConfig from 'config/app';
import { FEE_SATS_PER_KB_CASHTAB_LEGACY } from 'constants/transactions';
import {
    tokenTestWallet,
    supportedTokens,
} from 'components/Etokens/fixtures/mocks';
import {
    agoraOfferXecxAlphaOne,
    tokenMockXecx,
} from 'components/Agora/fixtures/mocks';
import { Ecc } from 'ecash-lib';
import { MockAgora } from '../../../../../modules/mock-chronik-client';
import { Agora, AgoraOffer, AgoraPartial } from 'ecash-agora';
import {
    XECX_APY_API_URL,
    XECX_MINTER_PK_HEX,
    XECX_SWEEPER_ADDRESS,
} from 'constants/tokens';
import { fromHex } from 'ecash-lib';

describe('<Stake />', () => {
    const ecc = new Ecc();
    let mockedChronik;

    beforeEach(async () => {
        mockedChronik = await initializeCashtabStateForTests(
            tokenTestWallet,
            localforage,
        );
        await localforage.setItem('settings', {
            fiatCurrency: 'usd',
            sendModal: false,
            autoCameraOn: false,
            hideMessagesFromUnknownSenders: false,
            balanceVisible: true,
            satsPerKb: FEE_SATS_PER_KB_CASHTAB_LEGACY,
        });
        for (const tokenMock of supportedTokens) {
            mockedChronik.setToken(tokenMock.tokenId, tokenMock.token);
            mockedChronik.setTx(tokenMock.tokenId, tokenMock.tx);
            mockedChronik.setUtxosByTokenId(tokenMock.tokenId, tokenMock.utxos);
            mockedChronik.setTxHistoryByTokenId(tokenMock.tokenId, []);
        }

        global.fetch = jest.fn();
        const priceApiUrl = `https://api.coingecko.com/api/v3/simple/price?ids=${appConfig.coingeckoId}&vs_currencies=usd&include_last_updated_at=true`;
        when(fetch)
            .calledWith(priceApiUrl)
            .mockResolvedValue({
                json: () =>
                    Promise.resolve({
                        ecash: { usd: 0.00003, last_updated_at: 1706644626 },
                    }),
            });
        when(fetch)
            .calledWith(XECX_APY_API_URL)
            .mockResolvedValue({
                ok: true,
                json: () => Promise.resolve({ apy: 0.040114 }),
            });
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        jest.clearAllMocks();
        await clearLocalForage(localforage);
    });

    it('Shows the staking pitch, position, and enforces the minimum stake', async () => {
        mockedChronik.setUtxosByAddress(XECX_SWEEPER_ADDRESS, [
            { sats: 1_000_000_00n },
        ]);
        const mockAgora = new MockAgora();
        mockAgora.setActiveOffersByTokenId(tokenMockXecx.tokenId, [
            agoraOfferXecxAlphaOne,
        ]);

        render(
            <CashtabTestWrapper
                chronik={mockedChronik}
                ecc={ecc}
                agora={mockAgora}
                route="/stake"
            />,
        );

        // Hero with live APY
        await waitFor(() =>
            expect(screen.getByTitle('Staking APY')).toHaveTextContent(
                'Earn 4.01% APY on your XEC',
            ),
        );

        // Position: the wallet holds 10k XECX
        expect(screen.getByTitle('Your stake')).toHaveTextContent(
            '10,000.00 XEC',
        );
        expect(screen.getByTitle('Available to stake')).toHaveTextContent(
            '9.97k XEC',
        );

        // Stake is the default mode, with plain-language amount input
        const amountInput = await screen.findByPlaceholderText('Amount');
        expect(screen.getByText('Amount to stake (XEC)')).toBeInTheDocument();
        const stakeButton = screen.getByRole('button', { name: 'Stake XEC' });
        expect(stakeButton).toBeDisabled();

        // The single minter offer has a large minimum; we say so in XEC
        expect(screen.getByText(/XEC at a time\./)).toHaveTextContent(
            'Hold 100k XECX or more to earn rewards every day.',
        );
        // The offer is priced 1:1, so there is no price notice
        expect(screen.queryByTitle('Stake price')).not.toBeInTheDocument();

        await userEvent.type(amountInput, '100');
        expect(
            await screen.findByText(/^Minimum stake is .* XEC$/),
        ).toBeInTheDocument();
        expect(stakeButton).toBeDisabled();

        // More than the wallet holds
        await userEvent.clear(amountInput);
        await userEvent.type(amountInput, '1000000');
        expect(
            await screen.findByText('You have 9.97k XEC available'),
        ).toBeInTheDocument();
    });

    it('Shows the price when staking is not 1:1, and no reward estimate below the daily minimum', async () => {
        // A minter offer priced 2% over 1:1, small enough for this wallet
        const params = AgoraPartial.approximateParams({
            offeredAtoms: 1_000_000_00n,
            priceNanoSatsPerAtom: 1_020_000_000n,
            makerPk: fromHex(XECX_MINTER_PK_HEX),
            minAcceptedAtoms: 1_000_00n,
            tokenId: tokenMockXecx.tokenId,
            tokenType: 0,
            tokenProtocol: 'ALP',
            enforcedLockTime: 1174486988,
        });
        const premiumOffer = new AgoraOffer({
            ...agoraOfferXecxAlphaOne,
            token: {
                ...agoraOfferXecxAlphaOne.token,
                atoms: params.offeredAtoms(),
            },
            variant: { type: 'PARTIAL', params },
        });
        const mockAgora = new MockAgora();
        mockAgora.setActiveOffersByTokenId(tokenMockXecx.tokenId, [
            premiumOffer,
        ]);

        render(
            <CashtabTestWrapper
                chronik={mockedChronik}
                ecc={ecc}
                agora={mockAgora}
                route="/stake"
            />,
        );

        // Before an amount is entered, the going price is called out, with
        // how long rewards take to make up the premium (2% at 4.01% APY)
        await waitFor(() =>
            expect(screen.getByTitle('Stake price')).toHaveTextContent(
                'Staking is priced 2.00% above 1:1 right now. Unstaking returns 1 XEC per XECX, so it takes about 182 days of rewards to break even.',
            ),
        );

        // Stake 5,100 XEC: about 5,000 XECX at 1.02 XEC each
        await userEvent.type(screen.getByPlaceholderText('Amount'), '5100');
        expect(await screen.findByText('Price')).toBeInTheDocument();
        expect(screen.getByText(/^1 XECX = 1\.02\d* XEC$/)).toBeInTheDocument();
        expect(screen.getByTitle('Stake price')).toBeInTheDocument();

        // 10k held + ~5k received is under 100k XECX: no reward estimate
        expect(screen.getByTitle('Daily reward minimum')).toHaveTextContent(
            /^You would hold 14,9\d\d\.\d\d XECX\. Rewards are paid every day on 100k XECX or more; smaller stakes may not earn every day\.$/,
        );
        expect(screen.queryByText('Estimated rewards')).not.toBeInTheDocument();
    });

    it('Percent shortcuts fill an amount the parser accepts in any locale', async () => {
        // ar-EG formats numbers with Arabic-Indic digits by default
        const originalLanguage = window.navigator.language;
        Object.defineProperty(window.navigator, 'language', {
            configurable: true,
            get: () => 'ar-EG',
        });
        try {
            mockedChronik.setUtxosByAddress(XECX_SWEEPER_ADDRESS, [
                { sats: 1_000_000_00n },
            ]);
            const mockAgora = new MockAgora();
            mockAgora.setActiveOffersByTokenId(tokenMockXecx.tokenId, []);
            render(
                <CashtabTestWrapper
                    chronik={mockedChronik}
                    ecc={ecc}
                    agora={mockAgora}
                    route="/stake?mode=unstake"
                />,
            );

            // 25% of the wallet's 10k XECX
            await userEvent.click(
                await screen.findByRole('button', { name: 'Unstake 25%' }),
            );
            // ASCII digits with the locale's grouping, as Max fills it
            expect(screen.getByPlaceholderText('Amount')).toHaveValue('2٬500');
            expect(
                screen.getByRole('button', { name: 'Unstake to XEC' }),
            ).toBeEnabled();
        } finally {
            Object.defineProperty(window.navigator, 'language', {
                configurable: true,
                get: () => originalLanguage,
            });
        }
    });

    it('Unstakes XECX 1:1 for XEC with an instant-unstake progress toast', async () => {
        // Fixed Date and Math.random keep the unstake listing deterministic
        const RealDate = Date;
        const mockedDate = new RealDate('2022-01-01T12:00:00.000Z');
        jest.spyOn(global, 'Date').mockImplementation(() => mockedDate);
        global.Date.now = () => RealDate.now();
        jest.spyOn(global.Math, 'random').mockReturnValue(0.5);

        // Hot wallet can cover this 10k XECX unstake
        mockedChronik.setUtxosByAddress(XECX_SWEEPER_ADDRESS, [
            { sats: 1_000_000_00n },
        ]);

        // Same listing the token page builds for a 10k XECX redeem
        const offerHex =
            '0200000002ef76d01776229a95c45696cf68f2f98c8332d0c53e3f24e73fd9c6deaf792618030000006441338c58600f2e17d0d960855cd4c7c53064d0f7013605b1f5e1d051275f8c76aad64f9745fe3c19d947ac79726620ba8ec18fe7eebd12e3e86bd93d17f30d7fe24121031d4603bdc23aca9432f903e3cf5975a3f655cc3fa5057c61d00dfc1ca5dfd02dffffffff88bb5c0d60e11b4038b00af152f9792fa954571ffdd2413a85f1c26bfd930c25010000006441031c4dcb7fea6c8f947e2534c24ea9f60e55879cd2a403355797681ee3c6944c8535e3576aeefb99c365033be5132bbcc731b1a9368623b074a930fa9e2fc69e4121031d4603bdc23aca9432f903e3cf5975a3f655cc3fa5057c61d00dfc1ca5dfd02dffffffff030000000000000000806a504b41475230075041525449414c00002a9e437b630800002a9e437b63080000805e24849cf7ff7f2099c53f031d4603bdc23aca9432f903e3cf5975a3f655cc3fa5057c61d00dfc1ca5dfd02d31534c5032000453454e44d44ecf795494b063aa10be876868880df8ef822577c1a546fb1cd9b6c2f57bc60140420f000000220200000000000017a9146bb29d3d6088183f80fceb07bd5e203f166d954687f6320f00000000001976a9143a5fb236934ec078b4507c303d3afd82067f8fc188ac00000000';
        const offerTxid =
            '781fde086adc3894b783698e7732e662bef9aec345facbd57422e1b3e9f13201';
        mockedChronik.setBroadcastTx(offerHex, offerTxid);
        mockedChronik.setUtxosByScript(
            'p2sh',
            '6bb29d3d6088183f80fceb07bd5e203f166d9546',
            [],
        );

        // A real Agora is needed to build the unstake partial
        const agora = new Agora(mockedChronik);

        render(
            <CashtabTestWrapper
                chronik={mockedChronik}
                ecc={ecc}
                agora={agora}
                route="/stake?mode=unstake"
            />,
        );

        const unstakeButton = await screen.findByRole('button', {
            name: 'Unstake to XEC',
        });
        expect(unstakeButton).toBeDisabled();

        // Instant capacity is shown up front
        expect(
            await screen.findByTitle('Instant unstake capacity'),
        ).toHaveTextContent(
            'Up to 1M XEC can be unstaked instantly right now.',
        );

        // Below dust
        const amountInput = screen.getByPlaceholderText('Amount');
        await userEvent.type(amountInput, '5.45');
        expect(
            screen.getByText('Minimum unstake is 5.46 XECX'),
        ).toBeInTheDocument();
        expect(unstakeButton).toBeDisabled();

        // Max fills the staked balance
        await userEvent.click(
            screen.getByRole('button', { name: 'Unstake max' }),
        );
        expect(amountInput).toHaveValue('10,000.00');
        expect(unstakeButton).toBeEnabled();

        await userEvent.click(unstakeButton);
        expect(
            await screen.findByText('Unstake 10,000.00 XECX?'),
        ).toBeInTheDocument();
        // "You receive" in both the form and the confirm modal
        expect(
            screen.getAllByText('10,000.00 XEC', { selector: 'span' }),
        ).toHaveLength(2);

        await userEvent.click(screen.getByRole('button', { name: 'Confirm' }));

        expect(
            await screen.findByText('Unstaking 10,000.00 XECX'),
        ).toBeInTheDocument();
    });
});
