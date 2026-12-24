import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "AHME",
  description: "AHME - AI-Human Mixed Editor",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="ja" suppressHydrationWarning>
      <head>
        <meta
          httpEquiv="Content-Security-Policy"
          content="default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob: file: app: http://localhost:* https://cdn.jsdelivr.net; connect-src 'self' ws: wss: http://localhost:* https://api.tavily.com https://cdn.jsdelivr.net; img-src 'self' data: blob: file: app: http://localhost:*; font-src 'self' data: file: app: https://cdn.jsdelivr.net;"
        />
      </head>
      <body className="antialiased">
        {children}
      </body>
    </html>
  );
}
