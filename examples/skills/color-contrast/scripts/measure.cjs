function luminance(color, field) {
  if (!/^#[a-f0-9]{6}$/i.test(color)) throw Error(field + ' 需要 #RRGGBB 格式的不透明颜色');
  const [red, green, blue] = color.slice(1).match(/../g).map(hex => {
    const channel = parseInt(hex, 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

try {
  const a = luminance(process.argv[2], 'foreground');
  const b = luminance(process.argv[3], 'background');
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  console.log(JSON.stringify({ ratio: Number(ratio.toFixed(4)), normalAA: ratio >= 4.5, largeAA: ratio >= 3 }));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
