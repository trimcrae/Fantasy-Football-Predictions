const SECONDARY = Object.freeze({
  ARI: '#000000', ATL: '#000000', BAL: '#9E7C0C', BUF: '#C60C30', CAR: '#101820',
  CHI: '#C83803', CIN: '#000000', CLE: '#FF3C00', DAL: '#869397', DEN: '#002244',
  DET: '#B0B7BC', GB: '#FFB612', HOU: '#A71930', IND: '#A2AAAD', JAX: '#D7A22A',
  KC: '#FFB81C', LA: '#FFA300', LAC: '#FFC20E', LV: '#A5ACAF', MIA: '#FC4C02',
  MIN: '#FFC62F', NE: '#C60C30', NO: '#101820', NYG: '#A71930', NYJ: '#000000',
  PHI: '#A5ACAF', PIT: '#101820', SEA: '#69BE28', SF: '#B3995D', TB: '#34302B',
  TEN: '#4B92DB', WAS: '#FFB612',
});
const hex = value => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : null;
const rgb = color => [1, 3, 5].map(index => parseInt(color.slice(index, index + 2), 16));
export function mixColor(color, other, weight) {
  const a = rgb(color), b = rgb(other);
  return '#' + a.map((value, index) => Math.round(value * (1 - weight) + b[index] * weight).toString(16).padStart(2, '0')).join('');
}
function luminance(color) {
  const values = rgb(color).map(value => value / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
  return values[0] * .2126 + values[1] * .7152 + values[2] * .0722;
}
function readable(color) {
  let result = color;
  while (1.05 / (luminance(result) + .05) < 4.5) result = mixColor(result, '#000000', .15);
  return result;
}
export function teamPalette(team = {}) {
  const primary = hex(team.color) || '#00338D';
  const secondary = hex(team.secondaryColor) || hex(team.color2) || SECONDARY[team.id] || '#C60C30';
  return { primary, secondary, primaryText: readable(primary), secondaryText: readable(secondary),
    onPrimary: luminance(primary) > .179 ? '#101820' : '#ffffff',
    onSecondary: luminance(secondary) > .179 ? '#101820' : '#ffffff',
    ink: mixColor(primary, '#101820', .8), muted: mixColor(primary, '#63717c', .8),
    paper: mixColor(primary, '#ffffff', .97), soft: mixColor(primary, '#ffffff', .93),
    line: mixColor(primary, '#ffffff', .81), secondarySoft: mixColor(secondary, '#ffffff', .92) };
}
export function applyTeamPalette(team, root = document.documentElement) {
  const palette = teamPalette(team);
  const variables = { 'team-color': palette.primary, 'team-primary': palette.primary,
    'team-secondary': palette.secondary, 'team-primary-text': palette.primaryText,
    'team-secondary-text': palette.secondaryText, 'on-primary': palette.onPrimary,
    'on-secondary': palette.onSecondary, ink: palette.ink, muted: palette.muted,
    paper: palette.paper, soft: palette.soft, line: palette.line, accent: palette.secondaryText,
    blue: palette.primaryText, 'secondary-soft': palette.secondarySoft };
  for (const [key, value] of Object.entries(variables)) root.style.setProperty(`--${key}`, value);
  return palette;
}
