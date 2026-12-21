// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import React from 'react';
import { ThemeProvider } from 'styled-components';
import { theme } from 'assets/styles/theme';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom';
import { AgoraOffer } from 'ecash-agora';
import { WalletContext } from 'wallet/context';
import CashtabState from 'config/CashtabState';

const mockFindLegacyAgoraOffers = jest.fn();
const mockConfirmBiometricBroadcast = jest.fn();
const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();

jest.mock('components/Agora/legacyOffers', () => ({
    findLegacyAgoraOffers: (...args: unknown[]) =>
        mockFindLegacyAgoraOffers(...args),
}));

jest.mock('services/biometricLockService', () => ({
    confirmBiometricBroadcast: (...args: unknown[]) =>
        mockConfirmBiometricBroadcast(...args),
}));

jest.mock('react-toastify', () => ({
    toast: {
        success: (...args: unknown[]) => mockToastSuccess(...args),
        error: (...args: unknown[]) => mockToastError(...args),
    },
}));

import LegacyAgoraOffersPrompt, {
    LEGACY_AGORA_MODAL_TITLE_PLURAL,
    LEGACY_AGORA_MODAL_TITLE_SINGULAR,
} from 'components/App/LegacyAgoraOffersPrompt';

const makeMockOffer = (txid: string, cancelMock: jest.Mock): AgoraOffer =>
    ({
        outpoint: { txid, outIdx: 1 },
        token: {
            tokenId:
                '0387947fd575db4fb19a3e322f635dec37fd192b5941625b66bc4b2c3008cbf0',
            tokenType: {
                protocol: 'ALP',
                type: 'ALP_TOKEN_TYPE_STANDARD',
                number: 0,
            },
            atoms: 26722n,
            isMintBaton: false,
        },
        cancel: cancelMock,
    }) as unknown as AgoraOffer;

const makeContextValue = (overrides: Record<string, unknown> = {}) => {
    const cashtabState = new CashtabState();
    return {
        chronik: {},
        agora: {},
        ecc: {},
        fiatPrice: null,
        cashtabLoaded: true,
        loading: false,
        apiError: false,
        updateCashtabState: jest.fn(),
        processChronikWsMsg: jest.fn(),
        cashtabState,
        ecashWallet: {
            address: 'ecash:qp0000000000000000000000000000000000000000',
        },
        saveWallet: jest.fn(),
        deleteWallet: jest.fn(),
        update: jest.fn().mockResolvedValue(undefined),
        refreshTransactionHistory: jest.fn().mockResolvedValue(undefined),
        ...overrides,
    };
};

const renderPrompt = (contextValue = makeContextValue()) =>
    render(
        <ThemeProvider theme={theme}>
            <WalletContext.Provider value={contextValue as never}>
                <LegacyAgoraOffersPrompt />
            </WalletContext.Provider>
        </ThemeProvider>,
    );

describe('<LegacyAgoraOffersPrompt />', () => {
    beforeEach(() => {
        mockFindLegacyAgoraOffers.mockReset();
        mockConfirmBiometricBroadcast.mockReset();
        mockConfirmBiometricBroadcast.mockResolvedValue(true);
        mockToastSuccess.mockReset();
        mockToastError.mockReset();
    });

    it('stays hidden when no legacy offers are found', async () => {
        mockFindLegacyAgoraOffers.mockResolvedValue([]);
        renderPrompt();

        await waitFor(() => {
            expect(mockFindLegacyAgoraOffers).toHaveBeenCalledTimes(1);
        });
        expect(
            screen.queryByText(LEGACY_AGORA_MODAL_TITLE_SINGULAR),
        ).not.toBeInTheDocument();
    });

    it('shows the modal and dismisses on Later without canceling', async () => {
        const user = userEvent.setup();
        const cancelMock = jest.fn();
        mockFindLegacyAgoraOffers.mockResolvedValue([
            makeMockOffer('aa'.repeat(32), cancelMock),
        ]);

        renderPrompt();
        expect(
            await screen.findByText(LEGACY_AGORA_MODAL_TITLE_SINGULAR),
        ).toBeInTheDocument();

        await user.click(screen.getByText('Later'));
        expect(
            screen.queryByText(LEGACY_AGORA_MODAL_TITLE_SINGULAR),
        ).not.toBeInTheDocument();
        expect(cancelMock).not.toHaveBeenCalled();
    });

    it('cancels all legacy offers on OK, shows toast, and refreshes wallet state', async () => {
        const user = userEvent.setup();
        const cancelMock1 = jest
            .fn()
            .mockResolvedValue({ success: true, broadcasted: ['tx1'] });
        const cancelMock2 = jest
            .fn()
            .mockResolvedValue({ success: true, broadcasted: ['tx2'] });
        mockFindLegacyAgoraOffers.mockResolvedValue([
            makeMockOffer('aa'.repeat(32), cancelMock1),
            makeMockOffer('bb'.repeat(32), cancelMock2),
        ]);

        const ctx = makeContextValue();
        renderPrompt(ctx);
        expect(
            await screen.findByText(LEGACY_AGORA_MODAL_TITLE_PLURAL),
        ).toBeInTheDocument();

        await user.click(screen.getByText('OK'));

        await waitFor(() => {
            expect(cancelMock1).toHaveBeenCalledTimes(1);
            expect(cancelMock2).toHaveBeenCalledTimes(1);
        });
        expect(mockConfirmBiometricBroadcast).toHaveBeenCalledTimes(1);
        expect(mockToastSuccess).toHaveBeenCalledWith(
            'Canceled 2 legacy Agora offers',
        );
        expect(ctx.update).toHaveBeenCalledTimes(1);
        expect(ctx.refreshTransactionHistory).toHaveBeenCalledTimes(1);
        expect(
            screen.queryByText(LEGACY_AGORA_MODAL_TITLE_PLURAL),
        ).not.toBeInTheDocument();
    });

    it('shows error toast and keeps failed offer in modal when cancel fails', async () => {
        const user = userEvent.setup();
        const cancelMock = jest
            .fn()
            .mockRejectedValue(new Error('Insufficient fuel'));
        mockFindLegacyAgoraOffers.mockResolvedValue([
            makeMockOffer('aa'.repeat(32), cancelMock),
        ]);

        const consoleErrorSpy = jest
            .spyOn(console, 'error')
            .mockImplementation(() => {});

        renderPrompt();
        expect(
            await screen.findByText(LEGACY_AGORA_MODAL_TITLE_SINGULAR),
        ).toBeInTheDocument();

        await user.click(screen.getByText('OK'));

        await waitFor(() => {
            expect(mockToastError).toHaveBeenCalledWith(
                'Error: Insufficient fuel',
            );
        });
        expect(
            screen.getByText(LEGACY_AGORA_MODAL_TITLE_SINGULAR),
        ).toBeInTheDocument();

        consoleErrorSpy.mockRestore();
    });

    it('retries scan if an earlier scan failed or was interrupted by loading', async () => {
        const cancelMock = jest.fn();
        mockFindLegacyAgoraOffers
            .mockRejectedValueOnce(new Error('transient chronik error'))
            .mockResolvedValueOnce([
                makeMockOffer('cc'.repeat(32), cancelMock),
            ]);

        const ctx = makeContextValue();
        const { rerender } = renderPrompt(ctx);

        await waitFor(() => {
            expect(mockFindLegacyAgoraOffers).toHaveBeenCalledTimes(1);
        });
        expect(
            screen.queryByText(LEGACY_AGORA_MODAL_TITLE_SINGULAR),
        ).not.toBeInTheDocument();

        // Simulate loading toggle triggering a re-check
        rerender(
            <ThemeProvider theme={theme}>
                <WalletContext.Provider
                    value={{ ...ctx, loading: true } as never}
                >
                    <LegacyAgoraOffersPrompt />
                </WalletContext.Provider>
            </ThemeProvider>,
        );
        rerender(
            <ThemeProvider theme={theme}>
                <WalletContext.Provider
                    value={{ ...ctx, loading: false } as never}
                >
                    <LegacyAgoraOffersPrompt />
                </WalletContext.Provider>
            </ThemeProvider>,
        );

        expect(
            await screen.findByText(LEGACY_AGORA_MODAL_TITLE_SINGULAR),
        ).toBeInTheDocument();
        expect(mockFindLegacyAgoraOffers).toHaveBeenCalledTimes(2);
    });

    it('does not overwrite wallet B offers if wallet A cancel finishes after switching', async () => {
        const user = userEvent.setup();
        let resolveCancelA!: (value: {
            success: boolean;
            broadcasted: string[];
        }) => void;
        const cancelMockA = jest.fn(
            () =>
                new Promise<{ success: boolean; broadcasted: string[] }>(
                    resolve => {
                        resolveCancelA = resolve;
                    },
                ),
        );
        const cancelMockB = jest.fn();
        const offerA = makeMockOffer('aa'.repeat(32), cancelMockA);
        const offerB = makeMockOffer('bb'.repeat(32), cancelMockB);

        mockFindLegacyAgoraOffers
            .mockResolvedValueOnce([offerA])
            .mockResolvedValueOnce([offerB]);

        const ctxA = makeContextValue({
            ecashWallet: {
                address: 'ecash:qpaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            },
        });
        const ctxB = makeContextValue({
            ecashWallet: {
                address: 'ecash:qpbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            },
        });

        const { rerender } = renderPrompt(ctxA);
        expect(
            await screen.findByText(LEGACY_AGORA_MODAL_TITLE_SINGULAR),
        ).toBeInTheDocument();

        // Start canceling wallet A's offer (stays pending)
        await user.click(screen.getByText('OK'));
        await waitFor(() => {
            expect(cancelMockA).toHaveBeenCalledTimes(1);
        });

        // Switch to wallet B before wallet A's cancel resolves
        rerender(
            <ThemeProvider theme={theme}>
                <WalletContext.Provider value={ctxB as never}>
                    <LegacyAgoraOffersPrompt />
                </WalletContext.Provider>
            </ThemeProvider>,
        );
        expect(
            await screen.findByText(LEGACY_AGORA_MODAL_TITLE_SINGULAR),
        ).toBeInTheDocument();

        // Resolve wallet A's cancel; wallet B's modal must remain open
        resolveCancelA({ success: true, broadcasted: ['txA'] });
        await waitFor(() => {
            expect(mockToastSuccess).toHaveBeenCalledWith(
                'Canceled legacy Agora offer',
            );
        });
        expect(
            screen.getByText(LEGACY_AGORA_MODAL_TITLE_SINGULAR),
        ).toBeInTheDocument();
    });

    it('prevents duplicate cancel execution when OK is clicked twice while biometric auth is pending', async () => {
        const user = userEvent.setup();
        let resolveBiometric!: (ok: boolean) => void;
        mockConfirmBiometricBroadcast.mockImplementationOnce(
            () =>
                new Promise<boolean>(resolve => {
                    resolveBiometric = resolve;
                }),
        );
        const cancelMock = jest
            .fn()
            .mockResolvedValue({ success: true, broadcasted: ['tx1'] });
        mockFindLegacyAgoraOffers.mockResolvedValue([
            makeMockOffer('dd'.repeat(32), cancelMock),
        ]);

        renderPrompt();
        expect(
            await screen.findByText(LEGACY_AGORA_MODAL_TITLE_SINGULAR),
        ).toBeInTheDocument();

        const okButton = screen.getByRole('button', { name: 'OK' });
        await user.click(okButton);
        await user.click(okButton);

        expect(mockConfirmBiometricBroadcast).toHaveBeenCalledTimes(1);

        resolveBiometric(true);
        await waitFor(() => {
            expect(cancelMock).toHaveBeenCalledTimes(1);
        });
    });

    it('re-scans wallet A on return if wallet A cancel failed after switching to wallet B', async () => {
        const user = userEvent.setup();
        let rejectCancelA!: (err: Error) => void;
        const cancelMockA = jest.fn(
            () =>
                new Promise<never>((_, reject) => {
                    rejectCancelA = reject;
                }),
        );
        const offerA = makeMockOffer('ee'.repeat(32), cancelMockA);

        mockFindLegacyAgoraOffers
            .mockResolvedValueOnce([offerA]) // initial scan for A
            .mockResolvedValueOnce([]) // scan for B
            .mockResolvedValueOnce([offerA]); // re-scan on return to A

        const ctxA = makeContextValue({
            ecashWallet: {
                address: 'ecash:qpaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            },
        });
        const ctxB = makeContextValue({
            ecashWallet: {
                address: 'ecash:qpbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            },
        });

        const consoleErrorSpy = jest
            .spyOn(console, 'error')
            .mockImplementation(() => {});

        const { rerender } = renderPrompt(ctxA);
        expect(
            await screen.findByText(LEGACY_AGORA_MODAL_TITLE_SINGULAR),
        ).toBeInTheDocument();

        await user.click(screen.getByText('OK'));
        await waitFor(() => {
            expect(cancelMockA).toHaveBeenCalledTimes(1);
        });

        // Switch to B while A's cancel is pending
        rerender(
            <ThemeProvider theme={theme}>
                <WalletContext.Provider value={ctxB as never}>
                    <LegacyAgoraOffersPrompt />
                </WalletContext.Provider>
            </ThemeProvider>,
        );
        await waitFor(() => {
            expect(mockFindLegacyAgoraOffers).toHaveBeenCalledTimes(2);
        });

        // Fail A's cancel while B is active
        rejectCancelA(new Error('Insufficient fuel'));
        await waitFor(() => {
            expect(mockToastError).toHaveBeenCalledWith(
                'Error: Insufficient fuel',
            );
        });

        // Switch back to A - should re-scan and show the modal again
        rerender(
            <ThemeProvider theme={theme}>
                <WalletContext.Provider value={ctxA as never}>
                    <LegacyAgoraOffersPrompt />
                </WalletContext.Provider>
            </ThemeProvider>,
        );
        expect(
            await screen.findByText(LEGACY_AGORA_MODAL_TITLE_SINGULAR),
        ).toBeInTheDocument();
        expect(mockFindLegacyAgoraOffers).toHaveBeenCalledTimes(3);

        consoleErrorSpy.mockRestore();
    });
});
