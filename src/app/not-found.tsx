export default function NotFound() {
  return (
    <main className="flex min-h-screen items-center justify-center bg-background px-6 text-foreground">
      <div className="max-w-md text-center">
        <p className="text-sm font-medium text-muted-foreground">
          404
        </p>
        <h1
          className="mt-3 text-3xl font-semibold tracking-tight"
          style={{ fontFamily: 'Georgia, "Times New Roman", ui-serif, serif' }}
        >
          Page not found
        </h1>
        <p className="mt-3 text-sm text-muted-foreground">
          This page doesn&apos;t exist, or it has moved.
        </p>
        {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- every page downloads this screen; a full load from a dead address costs nothing */}
        <a
          href="/dashboard"
          className="mt-6 inline-flex rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          Back to dashboard
        </a>
      </div>
    </main>
  );
}
