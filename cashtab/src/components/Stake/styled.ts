// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import styled from 'styled-components';

export const StakeCtn = styled.div`
    display: flex;
    flex-direction: column;
    align-items: stretch;
    width: 100%;
    max-width: 700px;
    margin: 20px auto;
    color: ${props => props.theme.primaryText};
    @media (max-width: 768px) {
        padding: 0 10px;
    }
`;

export const PositionRow = styled.div`
    display: flex;
    justify-content: space-between;
    gap: 12px;
    width: 100%;
    padding: 16px 20px;
    border-radius: 20px 20px 0 0;
    background-color: ${props => props.theme.secondaryBackground};
`;

export const PositionCol = styled.div<{ $alignRight?: boolean }>`
    display: flex;
    flex-direction: column;
    gap: 2px;
    text-align: ${props => (props.$alignRight ? 'right' : 'left')};
    label {
        font-size: var(--text-sm);
        line-height: var(--text-sm--line-height);
        color: ${props => props.theme.secondaryText};
    }
    div {
        font-size: var(--text-lg);
        line-height: var(--text-lg--line-height);
        font-weight: 600;
    }
`;

export const ModeSwitch = styled.div`
    display: flex;
    width: 100%;
    border-top: 1px solid ${props => props.theme.primaryBackground};
    background: ${props => props.theme.secondaryBackground};
`;

export const ModeBtn = styled.button<{ $active?: boolean }>`
    flex: 1;
    height: 44px;
    border: none;
    cursor: pointer;
    font-size: var(--text-base);
    font-weight: 600;
    color: ${props => props.theme.primaryText};
    background-color: ${props =>
        props.$active ? props.theme.accent : props.theme.secondaryBackground};
    &:not(:last-child) {
        border-right: 1px solid ${props => props.theme.primaryBackground};
    }
`;

export const StakeForm = styled.div`
    display: flex;
    flex-direction: column;
    gap: 10px;
    width: 100%;
    padding: 20px;
    border-radius: 0 0 20px 20px;
    background-color: ${props => props.theme.secondaryBackground};
    border-top: 1px solid ${props => props.theme.primaryBackground};
`;

export const SummaryRow = styled.div`
    display: flex;
    justify-content: space-between;
    gap: 12px;
    font-size: var(--text-sm);
    line-height: var(--text-sm--line-height);
    span:first-child {
        color: ${props => props.theme.secondaryText};
    }
    span:last-child {
        font-weight: 600;
        text-align: right;
    }
`;

export const Hint = styled.div`
    font-size: var(--text-sm);
    line-height: var(--text-sm--line-height);
    color: ${props => props.theme.secondaryText};
    text-align: left;
    a {
        color: ${props => props.theme.accent};
    }
`;

export const FooterLinks = styled.div`
    display: flex;
    justify-content: center;
    flex-wrap: wrap;
    gap: 16px;
    margin-top: 16px;
    font-size: var(--text-sm);
    line-height: var(--text-sm--line-height);
    a {
        color: ${props => props.theme.secondaryText};
    }
`;
