import type { Metadata } from "next";
import "./globals.css";
import { Providers } from "./providers";
import Navbar from "../components/layout/Navbar";
import { GoogleAnalytics } from "../components/analytics/GoogleAnalytics";

export const metadata: Metadata = {
  title: "Crossy - Find your next favorite movie, show, game, or book",
  description:
    "Discover your next favorite movie, show, game, or book across every medium with AI-powered cross-medium recommendations.",
  keywords: [
    "crossy",
    "media discovery",
    "cross-medium discovery",
    "movies",
    "tv",
    "music",
    "games",
    "books",
    "recommendations",
    "find your next favorite",
    "any medium",
  ],
  authors: [{ name: "Crossy" }],
  publisher: "Crossy",
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      "max-video-preview": -1,
      "max-image-preview": "large",
      "max-snippet": -1,
    },
  },
  openGraph: {
    title: "Crossy - Find your next favorite movie, show, game, or book",
    description:
      "Discover your next favorite movie, show, game, or book across every medium with AI-powered cross-medium recommendations.",
    url: "https://crossy.app/",
    siteName: "Crossy",
    type: "website",
    locale: "en_US",
    images: [
      { url: "/logo.png", width: 512, height: 512, alt: "Crossy Logo" },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "Crossy - Find your next favorite movie, show, game, or book",
    description:
      "Discover your next favorite movie, show, game, or book across every medium with AI-powered cross-medium recommendations.",
    images: ["/logo.png"],
    creator: "@crossymedia",
    site: "@crossymedia",
  },
  alternates: {
    canonical: "https://crossy.app/",
    languages: {
      en: "https://crossy.app/",
      "x-default": "https://crossy.app/",
    },
  },
  icons: [
    { rel: "icon", type: "image/x-icon", url: "/favicon.ico" },
    { rel: "apple-touch-icon", sizes: "180x180", url: "/logo.png" },
    { rel: "apple-touch-icon", sizes: "152x152", url: "/logo.png" },
    { rel: "apple-touch-icon", sizes: "120x120", url: "/logo.png" },
    { rel: "apple-touch-icon", sizes: "76x76", url: "/logo.png" },
  ],
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body className="min-h-screen flex flex-col">
        <GoogleAnalytics />
        <Providers>
          <Navbar />
          <main className="flex-1 mx-auto w-full max-w-6xl px-4">{children}</main>
        </Providers>
      </body>
    </html>
  );
}
