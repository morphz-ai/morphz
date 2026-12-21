export function BrandMark() {
  return (
    <span className="brand__icon" aria-hidden="true">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        className="brand__mark"
        src="/brand/morphz-mark-cyan.svg"
        width={28}
        height={28}
        alt=""
        decoding="async"
      />
      <svg className="brand__wings" viewBox="0 0 96 96" width="28" height="28" focusable="false">
        <path className="brand__wing brand__wing--left" d="M13 18C13 10.8 21.4 7.6 26.8 12.2C33.8 18.2 40.6 29.2 44.6 38.4C45.6 40.7 45.6 43.3 44.8 45.6C41.8 54.4 39.2 66.2 35.8 73.6C32.2 81.4 23.2 84.8 16.6 80.2C11.4 76.6 10.4 69.2 12.4 60.4C14.2 52.6 13 43.2 13 34Z" />
        <path className="brand__wing brand__wing--right" d="M83 18C83 10.8 74.6 7.6 69.2 12.2C62.2 18.2 55.4 29.2 51.4 38.4C50.4 40.7 50.4 43.3 51.2 45.6C54.2 54.4 56.8 66.2 60.2 73.6C63.8 81.4 72.8 84.8 79.4 80.2C84.6 76.6 85.6 69.2 83.6 60.4C81.8 52.6 83 43.2 83 34Z" />
      </svg>
    </span>
  );
}
