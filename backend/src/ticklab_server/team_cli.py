"""CLI administrative commands for TickLab team initialization."""

from __future__ import annotations

import argparse
from collections.abc import Sequence
import sys

from .database import get_session, init_db
from .teams import TeamNotFoundError, TeamValidationError, assign_default_team_owner


def main(argv: Sequence[str] | None = None) -> int:
    """Execute TickLab team CLI subcommands and return process exit status."""
    parser = argparse.ArgumentParser(
        prog="python -m ticklab_server.team_cli",
        description="TickLab team workspace administration CLI.",
    )
    subparsers = parser.add_subparsers(dest="command", required=True)

    owner_parser = subparsers.add_parser(
        "set-default-owner",
        help="Explicitly assign the owner of the shared Default team.",
    )
    owner_parser.add_argument(
        "username",
        help="Existing TickLab username (case-insensitive) to assign as Default team owner.",
    )

    args = parser.parse_args(list(argv) if argv is not None else None)
    if args.command == "set-default-owner":
        init_db()
        try:
            with get_session() as db:
                detail = assign_default_team_owner(db, args.username)
        except (TeamNotFoundError, TeamValidationError) as exc:
            print(f"Error: {exc}", file=sys.stderr)
            return 1
        print(
            f"Assigned '{args.username}' as owner of Default team '{detail.team.id}' "
            f"({len(detail.members)} total members)."
        )
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
