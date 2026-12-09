// Edge-rendered SEO landing pages, sitemap.xml, and robots.txt for LoftLink
// Zero client-side JS required for Google/Bing indexing; instant 1-tap handoff to Blazor WASM app.

const ORIGIN = "https://loftlink.dondlingergc.com";

const SEO_PAGES = {
  "/airdrop-for-windows": {
    slug: "/airdrop-for-windows",
    title: "AirDrop for Windows & iPhone — Direct Local Wi-Fi File Transfer | LoftLink",
    description:
      "Send photos, videos, and multi-GB files between iPhone, iPad, Android, and Windows PC over local Wi-Fi with zero cloud storage and no desktop install. Auto-converts .HEIC to .JPG.",
    eyebrow: "AIRDROP ALTERNATIVE FOR WINDOWS & IPHONE",
    h1: "AirDrop-Speed File Transfer Between iPhone & Windows PC",
    lead: "Beam full-resolution photos, 4K videos, and multi-GB files directly over your local Wi-Fi — zero cloud uploads, zero USB cables, and zero desktop software required.",
    ctaPrimary: { label: "Launch Free Quick Drop →", href: "/tunnel" },
    ctaSecondary: { label: "Set Up Persistent Device Fleet", href: "/peers" },
    bullets: [
      ["No Install Required", "Open LoftLink in Safari on iPhone and Chrome/Edge on Windows — scan a QR code and beam directly peer-to-peer."],
      ["Auto .HEIC → .JPG Conversion", "Converts iPhone .HEIC photos on-device in-flight so Windows opens them immediately without codec packs."],
      ["Push-to-Wake Transfer Basket", "Pair your PC and iPhone once, stage files on Windows, and wake your sleeping iPhone with one tap."],
      ["100% Direct Local Wi-Fi (DTLS)", "Encrypted WebRTC DataChannels stream straight to disk (OPFS) with zero bytes stored on any server."]
    ],
    faq: [
      ["Do I have to install an app on my Windows PC or iPhone?", "No. LoftLink runs directly in your browser (Safari, Chrome, Edge) and can optionally be added to your iPhone Home Screen as a lightweight PWA."],
      ["Is there a file size limit?", "No. LoftLink streams multi-GB videos and archives directly to disk via OPFS over your local Wi-Fi router."],
      ["Is Quick Drop free?", "Yes — 1-on-1 Quick Drop is 100% free with zero login. Persistent Device Fleet includes 3 GB/month free."]
    ]
  },
  "/iphone-to-pc-transfer": {
    slug: "/iphone-to-pc-transfer",
    title: "Transfer Photos & Videos from iPhone to Windows PC Over Wi-Fi (Zero Cloud) | LoftLink",
    description:
      "Move original-quality iPhone photos and 4K videos to your Windows PC over local Wi-Fi in seconds. No iCloud, no USB cable, no compression, and automatic .HEIC to .JPG conversion.",
    eyebrow: "IPHONE TO WINDOWS PC • ZERO ICLOUD",
    h1: "Transfer iPhone Photos & 4K Videos to Windows PC Over Wi-Fi",
    lead: "Skip iCloud storage limits, broken Lightning cables, and emailing files to yourself. Scan one QR code with your iPhone camera and beam originals directly to your PC.",
    ctaPrimary: { label: "Start Free iPhone → PC Drop →", href: "/tunnel" },
    ctaSecondary: { label: "Pair My Devices Permanently", href: "/peers" },
    bullets: [
      ["Full Original Quality", "Zero recompression on photos or 4K/60fps ProRes & HEVC videos — exact byte-for-byte transfers."],
      ["Works With Your Normal iPhone Camera", "Point your standard iOS Camera app at the QR code on your PC — no App Store download needed."],
      ["Automatic .HEIC to .JPG / .PNG / .WebP", "Convert Apple's .HEIC camera format automatically as photos arrive on your Windows desktop."],
      ["Multi-GB Disk Streaming", "Streams huge video clips straight to disk without crashing mobile Safari or filling browser RAM."]
    ],
    faq: [
      ["Does LoftLink upload my photos to the cloud?", "Never. Transfers go directly from your iPhone to your Windows PC over encrypted local Wi-Fi WebRTC."],
      ["Can I send files from Windows back to my iPhone?", "Yes — LoftLink is fully 2-way. You can even stage files in your PC Transfer Basket and wake your iPhone with a push notification."],
      ["What if my iPhone and PC aren't on the same Wi-Fi?", "Quick Drop automatically handles cellular/CGNAT traversal over encrypted TLS 443 when needed."]
    ]
  },
  "/heic-to-jpg-wifi": {
    slug: "/heic-to-jpg-wifi",
    title: "Transfer & Auto-Convert iPhone .HEIC Photos to .JPG on Windows Over Wi-Fi | LoftLink",
    description:
      "Beam iPhone .HEIC photos straight to your Windows PC over Wi-Fi and convert them to .JPG, .PNG, or .WebP automatically on-device — no sketchy online HEIC converters.",
    eyebrow: "IN-FLIGHT .HEIC → .JPG CONVERTER",
    h1: "Beam iPhone .HEIC Photos to Windows as Ready-to-Use .JPG",
    lead: "Stop uploading private photos to ad-filled online HEIC converters. LoftLink transfers your iPhone photos over local Wi-Fi and converts .HEIC to .JPG, .PNG, or .WebP right on your device.",
    ctaPrimary: { label: "Convert & Transfer Free →", href: "/peers" },
    ctaSecondary: { label: "Try Login-Free Quick Drop", href: "/tunnel" },
    bullets: [
      ["100% On-Device Conversion", "Your photos never touch a third-party conversion server — decoded and encoded locally in the browser."],
      ["Batch 50+ Photos at Once", "Select an entire iPhone album and drop every photo straight into your Windows Downloads folder as .JPG."],
      ["Choose JPEG, PNG, or WebP", "Pick your preferred output format once in your Device Fleet settings — every future iPhone drop converts automatically."],
      ["Zero Cloud Storage Cost", "Direct LAN Wi-Fi WebRTC means blazing gigabit speeds and $0 cloud storage limits."]
    ],
    faq: [
      ["Why can't Windows open iPhone .HEIC files by default?", "Windows often requires a paid HEVC/HEIF Microsoft Store extension or third-party viewer. LoftLink converts .HEIC to standard .JPG automatically during transfer."],
      ["Are my photos uploaded to a server for conversion?", "No — conversion happens locally on-device with zero server storage."],
      ["How much does it cost?", "Quick Drop is free with no login. Persistent Device Fleet includes 3 GB/month free, or Unlimited for $4/mo ($29/yr)."]
    ]
  }
};

function esc(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderSeoHtml(page) {
  const canonical = `${ORIGIN}${page.slug}`;
  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: "LoftLink",
    applicationCategory: "UtilitiesApplication",
    operatingSystem: "Windows, macOS, iOS, iPadOS, Android, Linux",
    url: ORIGIN,
    offers: [
      { "@type": "Offer", price: "0", priceCurrency: "USD", name: "Free Tier (Quick Drop + 3 GB/mo Fleet)" },
      { "@type": "Offer", price: "4.00", priceCurrency: "USD", name: "LoftLink Unlimited Monthly" },
      { "@type": "Offer", price: "29.00", priceCurrency: "USD", name: "LoftLink Unlimited Annual" }
    ]
  };

  const bulletsHtml = page.bullets
    .map(
      ([title, desc]) =>
        `<div class="feat-card"><h3>${esc(title)}</h3><p>${esc(desc)}</p></div>`
    )
    .join("");

  const faqHtml = page.faq
    .map(
      ([q, a]) =>
        `<details class="faq-item"><summary>${esc(q)}</summary><p>${esc(a)}</p></details>`
    )
    .join("");

  const otherLinks = Object.values(SEO_PAGES)
    .filter((p) => p.slug !== page.slug)
    .map((p) => `<a href="${p.slug}">${esc(p.h1)}</a>`)
    .join(" · ");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${esc(page.title)}</title>
  <meta name="description" content="${esc(page.description)}" />
  <link rel="canonical" href="${canonical}" />
  <meta name="theme-color" content="#06080d" />
  <meta property="og:type" content="website" />
  <meta property="og:site_name" content="LoftLink" />
  <meta property="og:title" content="${esc(page.title)}" />
  <meta property="og:description" content="${esc(page.description)}" />
  <meta property="og:url" content="${canonical}" />
  <meta property="og:image" content="${ORIGIN}/og-card.png?v=20261206d" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${esc(page.title)}" />
  <meta name="twitter:description" content="${esc(page.description)}" />
  <meta name="twitter:image" content="${ORIGIN}/og-card.png?v=20261206d" />
  <link rel="icon" type="image/svg+xml" href="/icon.svg?v=20261206d" />
  <script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: radial-gradient(circle at top center, rgba(56, 189, 248, 0.14), transparent 48%), #06080d;
      color: #f1f5f9;
      line-height: 1.55;
      padding: 24px 16px 56px;
    }
    .wrap { max-width: 860px; margin: 0 auto; }
    .topbar {
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      padding: 10px 14px; border-radius: 14px;
      background: rgba(22, 26, 35, 0.85); border: 1px solid rgba(255,255,255,0.08);
      margin-bottom: 36px;
    }
    .brand { display: flex; align-items: center; gap: 10px; text-decoration: none; color: #f8fafc; font-weight: 800; font-size: 1.05rem; }
    .brand img { width: 26px; height: 26px; border-radius: 6px; }
    .top-cta {
      text-decoration: none; font-size: 0.85rem; font-weight: 700; color: #fff;
      background: linear-gradient(135deg, #2563eb, #0284c7); padding: 8px 14px; border-radius: 10px;
    }
    .eyebrow {
      display: inline-block; font-size: 0.74rem; font-weight: 800; letter-spacing: 0.08em;
      color: #38bdf8; background: rgba(56, 189, 248, 0.14); border: 1px solid rgba(56, 189, 248, 0.35);
      padding: 4px 10px; border-radius: 999px; margin-bottom: 14px;
    }
    h1 { font-size: clamp(1.9rem, 4.5vw, 2.85rem); line-height: 1.12; letter-spacing: -0.03em; margin: 0 0 14px; }
    .lead { font-size: 1.1rem; color: #cbd5e1; max-width: 680px; margin: 0 0 26px; }
    .cta-row { display: flex; flex-wrap: wrap; gap: 12px; margin-bottom: 40px; }
    .btn-primary {
      text-decoration: none; font-weight: 800; font-size: 1rem; color: #fff;
      background: linear-gradient(135deg, #2563eb, #0284c7);
      padding: 13px 22px; border-radius: 12px; box-shadow: 0 10px 28px rgba(37, 99, 235, 0.32);
    }
    .btn-secondary {
      text-decoration: none; font-weight: 700; font-size: 1rem; color: #e2e8f0;
      background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.16);
      padding: 13px 20px; border-radius: 12px;
    }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; margin-bottom: 40px; }
    .feat-card {
      background: rgba(20, 25, 35, 0.85); border: 1px solid rgba(255,255,255,0.08);
      border-radius: 16px; padding: 18px 20px;
    }
    .feat-card h3 { margin: 0 0 6px; font-size: 1.02rem; color: #7dd3fc; }
    .feat-card p { margin: 0; font-size: 0.92rem; color: #cbd5e1; }
    .faq-section h2 { font-size: 1.3rem; margin: 0 0 14px; }
    .faq-item {
      background: rgba(20, 25, 35, 0.72); border: 1px solid rgba(255,255,255,0.08);
      border-radius: 12px; padding: 14px 16px; margin-bottom: 10px;
    }
    .faq-item summary { cursor: pointer; font-weight: 700; color: #f8fafc; }
    .faq-item p { margin: 8px 0 0; color: #cbd5e1; font-size: 0.94rem; }
    footer {
      margin-top: 44px; padding-top: 20px; border-top: 1px solid rgba(255,255,255,0.08);
      font-size: 0.84rem; color: #94a3b8; display: flex; flex-direction: column; gap: 8px;
    }
    footer a { color: #7dd3fc; text-decoration: none; }
    footer a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <div class="wrap">
    <nav class="topbar">
      <a class="brand" href="/"><img src="/icon.svg?v=20261206d" alt="LoftLink" />LoftLink</a>
      <a class="top-cta" href="/">Open App →</a>
    </nav>

    <main>
      <span class="eyebrow">${esc(page.eyebrow)}</span>
      <h1>${esc(page.h1)}</h1>
      <p class="lead">${esc(page.lead)}</p>
      <div class="cta-row">
        <a class="btn-primary" href="${page.ctaPrimary.href}">${esc(page.ctaPrimary.label)}</a>
        <a class="btn-secondary" href="${page.ctaSecondary.href}">${esc(page.ctaSecondary.label)}</a>
      </div>

      <section class="grid">${bulletsHtml}</section>

      <section class="faq-section">
        <h2>Frequently Asked Questions</h2>
        ${faqHtml}
      </section>
    </main>

    <footer>
      <div><strong>LoftLink</strong> — Direct Local Wi-Fi WebRTC File Transfer &amp; Persistent Device Fleet</div>
      <div>More guides: <a href="/">LoftLink Home</a> · ${otherLinks}</div>
    </footer>
  </div>
</body>
</html>`;
}

export function handleSeoRoute(pathname) {
  if (pathname === "/robots.txt") {
    return new Response(
      `User-agent: *\nAllow: /\nDisallow: /api/\nSitemap: ${ORIGIN}/sitemap.xml\n`,
      {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
        },
      }
    );
  }

  if (pathname === "/sitemap.xml") {
    const urls = ["/", "/tunnel", "/peers", ...Object.keys(SEO_PAGES)];
    const entries = urls
      .map(
        (u) =>
          `  <url><loc>${ORIGIN}${u}</loc><changefreq>weekly</changefreq><priority>${u === "/" ? "1.0" : "0.8"}</priority></url>`
      )
      .join("\n");
    return new Response(
      `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</urlset>\n`,
      {
        status: 200,
        headers: {
          "Content-Type": "application/xml; charset=utf-8",
          "Cache-Control": "public, max-age=3600",
        },
      }
    );
  }

  const page = SEO_PAGES[pathname];
  if (page) {
    return new Response(renderSeoHtml(page), {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "public, max-age=600, must-revalidate",
      },
    });
  }

  return null;
}
