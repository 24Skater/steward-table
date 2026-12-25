import { auth } from "@/lib/auth";
import Link from "next/link";
import { redirect } from "next/navigation";

export default async function KitchenLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await auth();
  if (!session?.user?.id) {
    redirect("/auth/sign-in");
  }

  return (
    <div className="flex h-screen flex-col print:block print:h-auto">
      <header className="flex shrink-0 justify-end gap-6 border-b border-slate-700 bg-slate-900 px-4 py-2 text-sm text-slate-300 print:hidden">
        <Link href="/profile" className="hover:text-white hover:underline">
          Profile
        </Link>
        <a
          href="/auth/signout?callbackUrl=/auth/sign-in"
          className="hover:text-white hover:underline"
        >
          Sign out
        </a>
      </header>
      <div className="min-h-0 flex-1 overflow-auto print:overflow-visible">{children}</div>
    </div>
  );
}
