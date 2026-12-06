// Copyright (c) 2026 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

export interface FAQ {
  question: string;
  answer: string;
}

export const faqs: FAQ[] = [
  {
    question: "What is eCash?",
    answer:
      "eCash is a cryptocurrency designed to be used as electronic cash. Just like email made it possible to send direct messages online, eCash makes it possible to send money directly to other people online, including payments for goods and services. The primary development team is Bitcoin ABC. The technology is a SHA-256 Proof-of-Work (PoW) UTXO blockchain, notable for its Avalanche-enhanced Nakamoto consensus (APoW) — the first and currently only PoW-based Avalanche implementation.",
  },
  {
    question: "Who is behind eCash?",
    answer:
      "The eCash project is open source, anyone can contribute according to what is laid out in the [eCash roadmap](https://e.cash/roadmap). The primary development team is Bitcoin ABC, founded by Amaury Séchet in 2017 with the goal to scale Bitcoin technology. The Bitcoin ABC team launched Bitcoin Cash (BCH) as a minority fork of Bitcoin (BTC) and maintained it until they forked again in 2020 into eCash XEC (formerly known as BCHA). Despite the team's departure from BCH, it is still following the scaling roadmap laid out in 2018.",
  },
  {
    question: "How do I get eCash?",
    answer:
      "Since eCash transactions go directly between you and whoever you're paying or getting paid by, you don't need a bank account to own it. Instead, you just need an electronic wallet. Once you have a wallet, you can get eCash by buying it on a [cryptocurrency exchange](https://e.cash/get-ecash) and then sending it to your wallet. Other people can also send eCash to your wallet. Another way to earn eCash is via [mining](https://e.cash/mining) or [staking](https://e.cash/staking). Our eCash [scorecard](https://scorecard.cash) ranks all services that support eCash based on different criteria like deposit times and withdrawal fees.",
  },
  {
    question: "What can I use eCash for?",
    answer:
      "You can use eCash to send and receive payments without the need for a bank account. It's available in every country, and you can send and receive cross-border payments anywhere in the world instantly. You can also use it to generate tokens and trade them or airdrop rewards to token holders. To create your own token, all you need to do is set up a [Cashtab](https://cashtab.com) wallet, claim free XEC to cover minting fees, and click 'create token' inside the tokens tab to fill out the form. To mint NFTs, which are a special kind of token, you can follow this [NFT guide](https://e.cash/blog/nfts).",
  },
  {
    question:
      "Where can I find eCash price information compared to other cryptocurrencies?",
    answer:
      "eCash price information is available at all leading crypto research sources, like [Coingecko](https://www.coingecko.com/en/coins/ecash), [Coinmarketcap](https://coinmarketcap.com/currencies/ecash/), and [Crypto.com](https://crypto.com/price/ecash).",
  },
  {
    question: "What is the supply of eCash?",
    answer:
      "eCash (XEC) has the same fixed supply as Bitcoin (BTC). The default base unit of eCash has 2 decimal places (100 satoshis). The default base unit of Bitcoin has 8 decimal places (100,000,000 satoshis), which explains why the total supply of eCash is nominally 21 trillion XEC instead of 21 million. The supply in terms of satoshis remains the same. Just like Bitcoin, ~95% of all the eCash that will ever exist has already been mined. The inflation rate for eCash is already low (less than 1% as of 2026), and will decrease to zero.",
  },
  {
    question: "Will XEC be burned to decrease supply?",
    answer:
      "No. We think XEC is valuable, and therefore we will not burn any.\n\nIt is also important to realize that eCash is different from tokens where the founding teams or institutional backers often hold a large proportion of the total supply. In such projects, the large amount of coins the team or VCs hold is still waiting to be released into the market, causing future inflation. XEC, on the other hand, is already about [90% issued](https://ecash.supply/), with its ledger history dating back to 2009 due to being a continuous fork of the Bitcoin ledger. The dev team holds only a small amount relative to total supply. This means that new supply of XEC into the market will continue to be very limited.",
  },
  {
    question: "What is the contract address?",
    answer:
      "XEC is not an ERC-20 token, it is its own blockchain similar to Bitcoin (BTC).\n\nThere is a 'wrapped XEC' token available on the Binance Smart Chain, with contract address [0x0Ef2e7602adD1733Bfdb17aC3094d0421B502cA3](https://github.com/binance-chain/bep20-issue-mirror-stats/blob/master/bep20-issue-mirror-stats.csv). Users should recognize that holding this BEP-20 token, or similar wrapped XEC products, has custodial risk as you have to trust that the custodian (in this case Binance) will hold the full reserves of native XEC safely. For this reason, we recommend that users hold their coins as real native XEC, in a wallet where they control the keys.\n\nTo hold native XEC yourself, you can use a [supporting wallet](https://e.cash/wallets). Write down the 'seed phrase' for your wallet and store that in a safe place. This is usually 12 words. The 12 words contain all information to restore your wallet in case you need to recover it in the future.",
  },
  {
    question: "What is the base unit of eCash?",
    answer:
      "eCash (XEC) uses a base unit of 100 satoshis, which makes it easy to send small payments because you no longer have to handle unwieldy decimal places. For instance, instead of sending 0.00001000 coins, you'll simply send 10.00 XEC, a human readable amount with 2 decimals like any common currency.",
  },
  {
    question: "How do I protect myself from scammers?",
    answer:
      "Some scammers will send you an email or message impersonating a member of an official team and ask you to 'verify' or 'migrate' your wallet—never click those links. Official team members and support will never send you an unsolicited email or message and never ask for wallet seeds or private keys. Never share your private keys or wallet seed with anyone and don't enter it anywhere online.\nScammers may also send you a link to a website that looks official but does not have the same URL. These are cloned pages that will steal your funds once you connect your wallet or make a transaction. Always make sure the URL in your browser bar is correct. Always confirm a scanned wallet address matches what you expected. Do not search online for eCash wallets, instead visit [e.cash/wallets](https://e.cash/wallets) to see a list of verified wallets that support eCash (XEC). When downloading a wallet, verifying its SHA256 hash is a reliable way to confirm it's legitimate.",
  },
  {
    question: "Is eCash using the Avalanche blockchain?",
    answer:
      'No, eCash is its own blockchain.\nIt is important to differentiate the Avalanche protocol from the cryptocurrency project known as "Avalanche" or "AVAX".\neCash\'s Avalanche implementation is completely separate and distinct from the Avalanche (AVAX) project. They have no connection, other than both using the protocol described in the [Avalanche whitepaper](https://ipfs.io/ipfs/QmUy4jh5mGNZvLkjies1RWM4YuvJh5o2FYopNPVYwrRVGV). Avalanche on eCash is its own implementation combining Avalanche with Nakamoto Proof-of-Work (APoW) which was developed from scratch by Bitcoin ABC. This puts eCash (XEC) in a technology leadership role, rather than having to rely on the innovation of others.',
  },
  {
    question: "Where did eCash come from?",
    answer:
      "On November 15, 2020, the Bitcoin Cash (BCH) blockchain split into two chains. One of those chains was called BCHA by exchanges for a time. This chain officially rebranded to eCash (XEC) on July 1, 2021.",
  },
  {
    question: "What's the difference between eCash and Bitcoin ABC?",
    answer:
      "eCash is a cryptocurrency, whereas Bitcoin ABC is the software businesses use to interact with and maintain the eCash network. The team behind the Bitcoin ABC software also operates under the same name.\n\nYou can learn more about Bitcoin ABC at [bitcoinabc.org](https://www.bitcoinabc.org/).",
  },
  {
    question: "Why is eCash listed as BCHA on some exchanges?",
    answer:
      "eCash was briefly known as Bitcoin Cash ABC (BCHA). The official eCash branding came into effect on July 1, 2021. Exchanges are strongly encouraged to update their older listings accordingly. You may still see eCash listed as BCHA or BCHABC on some exchanges if they haven't yet made the switch.",
  },
  {
    question:
      "I have coins on the Bitcoin Cash (BCH) network. How do I retrieve my eCash?",
    answer: `If you have Bitcoin Cash from before November 15th 2020, it is possible that you also have corresponding eCash (XEC). This is because eCash and Bitcoin Cash share a common history, and became separate currencies via a blockchain split. You can split the coins and retrieve your eCash by following the instructions in this [coin splitting guide](${process.env.NEXT_PUBLIC_SITE_URL}/blog/splitting-ecash-bch).`,
  },
  {
    question: "What's the best way to get technical support?",
    answer:
      "You can reach out via the official [eCash Telegram](https://t.me/eCash) or email to contact@e.cash.",
  },
];
