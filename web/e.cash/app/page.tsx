// Copyright (c) 2025 The Bitcoin developers
// Distributed under the MIT software license, see the accompanying
// file COPYING or http://www.opensource.org/licenses/mit-license.php.

import Hero from "./components/Home/Hero";
import TrustedBy from "./components/Home/TrustedBy";
import WhatWeDo from "./components/Home/WhatWeDo";
import DigitalPaymentLandscape from "./components/Home/DigitalPaymentLandscape";
import PoweringPayments from "./components/Home/PoweringPayments";
import BentoGrid from "./components/Home/BentoGrid";
import AvalancheEnhanced from "./components/Home/AvalancheEnhanced";
import Developers from "./components/Home/Developers";
import CardCarousel from "./components/Home/CardCarousel";
import Quotes from "./components/Home/Quotes";
import FeaturedArticles from "./components/Home/FeaturedArticles";
import GettingStarted from "./components/Home/GettingStarted";
import FAQ from "./components/Home/FAQ";
import TeamList from "./components/Home/TeamList";
import { faqs } from "./data/faqs";

export default function Home() {
  const faqSchema = {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faqs.map(({ question, answer }) => ({
      "@type": "Question",
      name: question,
      acceptedAnswer: {
        "@type": "Answer",
        text: answer.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)"),
      },
    })),
  };

  return (
    <main>
      <Hero />
      <TrustedBy />
      <WhatWeDo />
      <DigitalPaymentLandscape />
      <PoweringPayments />
      <BentoGrid />
      <AvalancheEnhanced />
      <div className="bg-[linear-gradient(-135deg,_#1F1428,_#090916,_#0F1528,_#090916)] pb-30">
        <Developers />
        <CardCarousel />
        <Quotes />
        <TeamList />
      </div>
      <GettingStarted />
      <FeaturedArticles />
      <FAQ />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(faqSchema).replace(/</g, "\\u003c"),
        }}
      ></script>
    </main>
  );
}
