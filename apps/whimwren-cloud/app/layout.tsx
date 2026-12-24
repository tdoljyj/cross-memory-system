import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL("https://whimwren.com"),
  title: "Whimwren — 信息互联，汇聚共享。",
  description:
    "你定下的决定、进度和资料，都汇到一处。换个工具也能接着用，每一条都查得到出处。",
  openGraph: {
    title: "Whimwren — 信息互联，汇聚共享。",
    description:
      "你定下的决定、进度和资料，都汇到一处。换个工具也能接着用，每一条都查得到出处。",
    type: "website",
    images: [{ url: "/og.png", width: 1200, height: 630, alt: "Whimwren — 信息互联，汇聚共享。" }],
  },
  twitter: {
    card: "summary_large_image",
    title: "Whimwren — 信息互联，汇聚共享。",
    description:
      "你定下的决定、进度和资料，都汇到一处。换个工具也能接着用，每一条都查得到出处。",
    images: ["/og.png"],
  },
  icons: {
    icon: [
      { url: "/favicon.svg", type: "image/svg+xml", sizes: "16x16" },
      { url: "/whimwren-symbol-flat.svg", type: "image/svg+xml", sizes: "32x32" },
      { url: "/whimwren-symbol.svg", type: "image/svg+xml", sizes: "48x48" },
    ],
    shortcut: "/favicon.svg",
    apple: { url: "/apple-touch-icon.png", sizes: "180x180" },
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html:
              "try{var l=localStorage.getItem('whimwren-language');if(l===null)l=localStorage.getItem('clued-language');if(l!=='zh-CN'&&l!=='en'){l=(navigator.languages||[navigator.language]).some(function(x){return x&&x.toLowerCase().indexOf('zh')===0})?'zh-CN':'en'}document.documentElement.lang=l}catch(e){}",
          }}
        />
      </head>
      <body>{children}</body>
    </html>
  );
}
