/** The Caphub mark: the front of a card-catalogue drawer, label holder above the pull. Same path as app/icon.svg. */
export function BrandMark({ size = 22 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden="true">
      <path fillRule="evenodd" d="M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm2.5 4v4.5h9V7Zm1.5 8a3 3 0 0 0 6 0Z" />
    </svg>
  );
}
