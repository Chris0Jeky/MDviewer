// Time left, from the speed measured on this computer. No guess before there is a measurement.

/** The first passage also warms the model up, so it is not counted. */
const WARM_UP = 1;
const ENOUGH_PASSAGES = 4;
const ENOUGH_SECONDS = 2;

export function speedometer() {
  let seen = 0;
  let passages = 0;
  let chars = 0;
  let seconds = 0;
  return {
    add(length, ms) {
      if (seen++ < WARM_UP) return;
      passages += 1;
      chars += length;
      seconds += ms / 1000;
    },
    /** Seconds still needed for `charsLeft` characters, or null while still measuring. */
    secondsLeft(charsLeft) {
      if (charsLeft <= 0) return 0;
      if (passages < ENOUGH_PASSAGES || seconds < ENOUGH_SECONDS) return null;
      return charsLeft / (chars / seconds);
    },
  };
}

export function duration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${s % 60} s`;
  return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
}
