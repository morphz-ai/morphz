export function LinkArrow({ external = false }: { external?: boolean }) {
  return (
    <svg aria-hidden="true" width="1em" height="1em" viewBox="0 0 16 16"
      fill="none" stroke="currentColor" strokeWidth="1.4"
      strokeLinecap="round" strokeLinejoin="round">
      <path d={external ? "M3.5 12.5l9-9m-7 0h7v7" : "M2 8h12M9 3l5 5-5 5"} />
    </svg>
  );
}
