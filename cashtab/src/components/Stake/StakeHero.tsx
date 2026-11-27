// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import React from 'react';
import styled from 'styled-components';
import { Link } from 'react-router';

const HeroCtn = styled.div`
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    width: 100%;
    padding: 20px;
    margin-bottom: 12px;
    border-radius: 20px;
    background-color: ${props => props.theme.secondaryBackground};
    border: 1px solid ${props => props.theme.genesisGreen};
    color: ${props => props.theme.primaryText};
    text-align: center;
`;

const HeroHeadline = styled.div`
    font-size: var(--text-2xl);
    line-height: var(--text-2xl--line-height);
    font-weight: 700;
    span {
        color: ${props => props.theme.genesisGreen};
    }
`;

const HeroCta = styled(Link)`
    margin-top: 6px;
    font-size: var(--text-sm);
    line-height: var(--text-sm--line-height);
    font-weight: 600;
    color: ${props => props.theme.genesisGreen};
`;

const HeroSubline = styled.div`
    font-size: var(--text-sm);
    line-height: var(--text-sm--line-height);
    color: ${props => props.theme.secondaryText};
`;

/**
 * Format the XECX APY (a percent, e.g. 4.01) for display, or null if unknown.
 */
export const formatApy = (
    apy: number | null,
    userLocale: string,
): string | null => {
    if (typeof apy !== 'number' || !Number.isFinite(apy)) {
        return null;
    }
    return `${apy.toLocaleString(userLocale, {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    })}%`;
};

interface StakeHeroProps {
    /** XECX APY in percent, or null while loading / unavailable */
    xecxApy: number | null;
    userLocale: string;
    /** Show a link to the dedicated Stake screen (e.g. on the token page) */
    showStakeLink?: boolean;
}

/**
 * Headline pitch for staking XEC as XECX: live APY plus the three facts that
 * matter to a new staker (daily XEC rewards, no lock-up, 1:1 unstake).
 */
const StakeHero: React.FC<StakeHeroProps> = ({
    xecxApy,
    userLocale,
    showStakeLink = false,
}) => {
    const renderedApy = formatApy(xecxApy, userLocale);
    return (
        <HeroCtn title="Staking APY">
            <HeroHeadline>
                {renderedApy !== null ? (
                    <>
                        Earn <span>{renderedApy}</span> APY on your XEC
                    </>
                ) : (
                    'Earn staking rewards on your XEC'
                )}
            </HeroHeadline>
            <HeroSubline>
                Rewards paid daily in XEC · No lock-up · Unstake 1:1 to XEC
                anytime
            </HeroSubline>
            {showStakeLink && (
                <HeroCta to="/stake">Stake or unstake XEC →</HeroCta>
            )}
        </HeroCtn>
    );
};

export default StakeHero;
