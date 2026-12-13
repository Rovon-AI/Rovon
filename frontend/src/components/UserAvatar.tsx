import { cn } from "cn";
import { useState } from "react";
import { resolveApiUrl } from "@/lib/api";
import { getUserInitials } from "@/lib/avatarCrop";

export type UserAvatarSize = "xs" | "sm" | "md" | "lg" | "xl";

const SIZE_CLASSES: Record<UserAvatarSize, string> = {
  xs: "h-6 w-6 text-[10px]",
  sm: "h-8 w-8 text-xs",
  md: "h-9 w-9 text-xs",
  lg: "h-12 w-12 text-base",
  xl: "h-28 w-28 text-2xl",
};

interface UserAvatarProps {
  displayName: string;
  username: string;
  avatarUrl?: string | null;
  size?: UserAvatarSize;
  className?: string;
}

export function UserAvatar({
  displayName,
  username,
  avatarUrl,
  size = "md",
  className,
}: UserAvatarProps) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const resolvedUrl = resolveApiUrl(avatarUrl);
  const showImage = Boolean(resolvedUrl) && failedUrl !== resolvedUrl;
  const initials = getUserInitials(displayName, username);

  return (
    <span
      className={cn(
        "relative inline-flex shrink-0 select-none items-center justify-center overflow-hidden rounded-full border border-neutral-300 bg-neutral-100 font-mono font-bold text-neutral-800 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-100",
        SIZE_CLASSES[size],
        className,
      )}
    >
      {showImage && resolvedUrl ? (
        <img
          src={resolvedUrl}
          alt={displayName || username}
          onError={() => setFailedUrl(resolvedUrl)}
          className="h-full w-full rounded-full object-cover"
        />
      ) : (
        <span aria-hidden="true">{initials}</span>
      )}
    </span>
  );
}
