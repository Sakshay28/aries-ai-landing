"use client";
import { Menu } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useSidebar } from "./SidebarContext";
import Image from "next/image";
import Link from "next/link";

export default function AppHeader() {
  const { toggleMobile } = useSidebar();

  return (
    <header className="sticky top-0 z-30 flex h-16 items-center justify-between border-b border-border bg-card px-4 lg:hidden">
      <Button
        variant="ghost"
        size="icon"
        onClick={toggleMobile}
        className="h-9 w-9 text-foreground hover:bg-muted"
        aria-label="Open menu"
      >
        <Menu className="h-5 w-5" />
      </Button>
      <Link href="/" className="flex items-center gap-2 hover:opacity-90 transition-opacity">
        <div className="flex h-7 w-7 items-center justify-center rounded bg-white overflow-hidden shadow-sm">
          <Image src="/logo-mark.png" alt="Fourvia Chat Logo" width={28} height={28} className="object-contain" />
        </div>
        <span className="text-sm font-bold tracking-tight text-foreground">Fourvia Chat</span>
      </Link>
      <div className="flex items-center gap-1">
      </div>
    </header>
  );
}
