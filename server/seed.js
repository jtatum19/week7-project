import { replaceAll, flush, DATA_DIR } from './db.js';
import { uid } from './lib/id.js';
import { hashPassword } from './lib/auth.js';
import { defaultSettings } from './lib/defaults.js';
import { computeTotals } from './lib/pricing.js';
import { EMAIL_TEMPLATES, wrapEmail, render, buildMergeContext } from './lib/templates.js';

/**
 * Demo data generator.
 *
 * A field service app is unreadable when empty — you cannot tell whether a
 * dispatch board works without a day's worth of work on it. This builds a
 * plausible Austin HVAC/plumbing company with six months of history so every
 * screen, report, and route has something real to show.
 *
 * The PRNG is seeded, so the demo is identical on every machine.
 */

let state = 42;
const rand = () => {
  // mulberry32
  state |= 0;
  state = (state + 0x6d2b79f5) | 0;
  let t = Math.imul(state ^ (state >>> 15), 1 | state);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (items) => items[Math.floor(rand() * items.length)];
const pickSome = (items, count) => [...items].sort(() => rand() - 0.5).slice(0, count);
const between = (min, max) => min + rand() * (max - min);
const intBetween = (min, max) => Math.floor(between(min, max + 1));
const chance = (probability) => rand() < probability;

const DAY = 86400000;
const iso = (date) => new Date(date).toISOString();
const daysFromNow = (days, hour = 9, minute = 0) => {
  const date = new Date();
  date.setDate(date.getDate() + days);
  date.setHours(hour, minute, 0, 0);
  return date.toISOString();
};

// Austin-area neighborhoods, roughly placed. Real coordinates make the route
// map and drive-time math behave like the real thing.
const AREAS = [
  { name: 'Round Rock', city: 'Round Rock', zip: '78664', lat: 30.5083, lng: -97.6789 },
  { name: 'Cedar Park', city: 'Cedar Park', zip: '78613', lat: 30.505, lng: -97.8203 },
  { name: 'North Austin', city: 'Austin', zip: '78758', lat: 30.3872, lng: -97.7 },
  { name: 'Hyde Park', city: 'Austin', zip: '78751', lat: 30.3072, lng: -97.7278 },
  { name: 'Downtown', city: 'Austin', zip: '78701', lat: 30.2672, lng: -97.7431 },
  { name: 'East Austin', city: 'Austin', zip: '78702', lat: 30.2622, lng: -97.7161 },
  { name: 'South Congress', city: 'Austin', zip: '78704', lat: 30.2472, lng: -97.7539 },
  { name: 'Westlake Hills', city: 'Austin', zip: '78746', lat: 30.2849, lng: -97.8028 },
  { name: 'Circle C', city: 'Austin', zip: '78739', lat: 30.1866, lng: -97.8853 },
  { name: 'Pflugerville', city: 'Pflugerville', zip: '78660', lat: 30.4394, lng: -97.62 },
  { name: 'Buda', city: 'Buda', zip: '78610', lat: 30.0855, lng: -97.8403 },
  { name: 'Lakeway', city: 'Lakeway', zip: '78734', lat: 30.3641, lng: -97.9786 },
];

const STREETS = [
  'Oak Hollow', 'Live Oak', 'Bluebonnet', 'Comal', 'Barton Springs', 'Shoal Creek',
  'Guadalupe', 'Manchaca', 'Slaughter', 'Parmer', 'Anderson Mill', 'Spicewood Springs',
  'Bee Cave', 'Cypress Point', 'Wildflower', 'Red Bud', 'Mesquite', 'Pecan Grove',
  'Sagebrush', 'Limestone', 'Chisholm Trail', 'Silver Spur', 'Yaupon', 'Kingfisher',
];

const FIRST = ['James', 'Maria', 'Robert', 'Linda', 'David', 'Patricia', 'Michael', 'Sandra', 'Carlos', 'Angela',
  'Thomas', 'Rebecca', 'Daniel', 'Nicole', 'Kevin', 'Sofia', 'Brian', 'Denise', 'Anthony', 'Karen',
  'Steven', 'Michelle', 'Jorge', 'Rachel', 'Eric', 'Priya', 'Marcus', 'Diane', 'Trevor', 'Amara',
  'Nathan', 'Gloria', 'Peter', 'Yvonne', 'Samuel', 'Hannah'];
const LAST = ['Alvarez', 'Bennett', 'Castillo', 'Donovan', 'Ellison', 'Fletcher', 'Garza', 'Hughes',
  'Ibarra', 'Jennings', 'Kowalski', 'Lindqvist', 'Mendoza', 'Nakamura', "O'Brien", 'Petrov',
  'Quintero', 'Ramirez', 'Sandoval', 'Thibodeaux', 'Underwood', 'Vasquez', 'Whitfield', 'Yates'];

const COMPANIES = [
  ['Barton Creek Dental', 'commercial'],
  ['Lamar Street Bistro', 'commercial'],
  ['Riverbend Property Group', 'commercial'],
  ['Third Coast Coffee Roasters', 'commercial'],
  ['Congress Avenue Law', 'commercial'],
  ['Hill Country Veterinary', 'commercial'],
  ['Northgate Self Storage', 'commercial'],
  ['Zilker Montessori School', 'commercial'],
  ['Redbud Apartments', 'commercial'],
  ['Cedar Ridge Fitness', 'commercial'],
];

const PRICE_BOOK = [
  ['DIAG-01', 'Diagnostic service call', 'Service calls', 'service', 12900, 0, 60, ['hvac-service'], false],
  ['DIAG-02', 'After-hours emergency diagnostic', 'Service calls', 'service', 24900, 0, 60, ['hvac-service'], false],
  ['TUNE-01', 'AC precision tune-up', 'Maintenance', 'service', 14900, 3200, 75, ['hvac-service'], false],
  ['TUNE-02', 'Furnace safety inspection & tune-up', 'Maintenance', 'service', 13900, 3000, 60, ['hvac-service'], false],
  ['TUNE-03', 'Dual-system seasonal tune-up', 'Maintenance', 'service', 24900, 6000, 120, ['hvac-service'], false],
  ['LABOR-01', 'Standard labor', 'Labor', 'labor', 12500, 4800, 60, [], false],
  ['LABOR-02', 'Overtime labor', 'Labor', 'labor', 18750, 7200, 60, [], false],
  ['LABOR-03', 'Apprentice labor', 'Labor', 'labor', 7500, 2900, 60, [], false],
  ['CAP-45', 'Dual run capacitor 45/5 MFD', 'Parts', 'material', 18900, 3400, 20, [], true],
  ['CAP-60', 'Dual run capacitor 60/5 MFD', 'Parts', 'material', 21900, 4100, 20, [], true],
  ['CONT-30', 'Contactor, 30 amp 2-pole', 'Parts', 'material', 17500, 2800, 25, ['electrical'], true],
  ['MOT-BLW', 'Blower motor, 1/2 HP variable speed', 'Parts', 'material', 68900, 31000, 120, [], true],
  ['MOT-COND', 'Condenser fan motor 1/4 HP', 'Parts', 'material', 44900, 18500, 90, [], true],
  ['TXV-01', 'Thermostatic expansion valve', 'Parts', 'material', 38900, 14200, 120, ['refrigeration'], true],
  ['R410-LB', 'R-410A refrigerant (per lb)', 'Refrigerant', 'material', 8900, 3100, 10, ['refrigeration'], true],
  ['R32-LB', 'R-32 refrigerant (per lb)', 'Refrigerant', 'material', 7900, 2700, 10, ['refrigeration'], true],
  ['FILT-16', 'MERV 11 filter 16x25x1', 'Filters', 'material', 3400, 1100, 5, [], true],
  ['FILT-20', 'MERV 13 filter 20x25x4', 'Filters', 'material', 6900, 2400, 5, [], true],
  ['UV-01', 'UV air purification lamp', 'Indoor air quality', 'equipment', 64900, 24800, 90, ['hvac-service'], true],
  ['IAQ-02', 'Whole-home media air cleaner', 'Indoor air quality', 'equipment', 89900, 38000, 150, ['hvac-install'], true],
  ['TSTAT-01', 'Smart thermostat, installed', 'Controls', 'equipment', 47900, 18900, 60, ['controls'], true],
  ['TSTAT-02', 'Commercial 7-day programmable thermostat', 'Controls', 'equipment', 38900, 15200, 75, ['controls'], true],
  ['SYS-3T', '3-ton 16 SEER2 system, installed', 'Equipment', 'equipment', 899000, 468000, 480, ['hvac-install'], false],
  ['SYS-4T', '4-ton 16 SEER2 system, installed', 'Equipment', 'equipment', 1049000, 552000, 540, ['hvac-install'], false],
  ['SYS-5T', '5-ton 17 SEER2 system, installed', 'Equipment', 'equipment', 1289000, 682000, 600, ['hvac-install'], false],
  ['FURN-80', '80% AFUE gas furnace, installed', 'Equipment', 'equipment', 549000, 268000, 420, ['hvac-install', 'gas-line'], false],
  ['MINI-1Z', 'Ductless mini-split, single zone', 'Equipment', 'equipment', 549000, 272000, 420, ['hvac-install'], false],
  ['DUCT-01', 'Duct cleaning, whole home', 'Air distribution', 'service', 59900, 12000, 240, ['duct-cleaning'], false],
  ['DUCT-02', 'Duct sealing & repair', 'Air distribution', 'service', 89900, 22000, 300, ['hvac-install'], false],
  ['WH-40', '40 gal gas water heater, installed', 'Plumbing', 'equipment', 189000, 88000, 240, ['plumbing', 'water-heater'], false],
  ['WH-TL', 'Tankless water heater, installed', 'Plumbing', 'equipment', 429000, 212000, 420, ['plumbing', 'water-heater', 'gas-line'], false],
  ['DRAIN-01', 'Drain clearing, main line', 'Plumbing', 'service', 27900, 4200, 90, ['plumbing'], false],
  ['PLMB-01', 'Plumbing repair labor', 'Plumbing', 'labor', 14500, 5600, 60, ['plumbing'], false],
  ['TRIP-01', 'Trip charge, outside service area', 'Fees', 'fee', 4900, 0, 0, [], false],
  ['PERMIT-01', 'Municipal permit fee', 'Fees', 'fee', 15000, 15000, 0, [], false],
];

const JOB_TEMPLATES = [
  { title: 'No cooling — system not turning on', type: 'Repair', skills: ['hvac-service'], minutes: 90, priority: 'high', items: ['DIAG-01', 'CAP-45'] },
  { title: 'AC blowing warm air', type: 'Repair', skills: ['hvac-service', 'refrigeration'], minutes: 120, priority: 'high', items: ['DIAG-01', 'R410-LB'] },
  { title: 'Seasonal maintenance visit', type: 'Maintenance', skills: ['hvac-service'], minutes: 75, priority: 'normal', items: ['TUNE-01', 'FILT-16'] },
  { title: 'Furnace will not ignite', type: 'Repair', skills: ['hvac-service', 'gas-line'], minutes: 105, priority: 'high', items: ['DIAG-01', 'LABOR-01'] },
  { title: 'Condenser fan motor replacement', type: 'Repair', skills: ['hvac-service', 'electrical'], minutes: 120, priority: 'normal', items: ['DIAG-01', 'MOT-COND', 'LABOR-01'] },
  { title: 'Complete system replacement', type: 'Installation', skills: ['hvac-install'], minutes: 480, priority: 'normal', items: ['SYS-4T', 'PERMIT-01'] },
  { title: 'Smart thermostat installation', type: 'Installation', skills: ['controls'], minutes: 60, priority: 'low', items: ['TSTAT-01'] },
  { title: 'Water heater leaking', type: 'Emergency', skills: ['plumbing', 'water-heater'], minutes: 240, priority: 'emergency', items: ['DIAG-02', 'WH-40'] },
  { title: 'Main drain backing up', type: 'Repair', skills: ['plumbing'], minutes: 90, priority: 'high', items: ['DRAIN-01'] },
  { title: 'Duct cleaning service', type: 'Maintenance', skills: ['duct-cleaning'], minutes: 240, priority: 'low', items: ['DUCT-01'] },
  { title: 'Annual commercial RTU inspection', type: 'Inspection', skills: ['hvac-service', 'refrigeration'], minutes: 180, priority: 'normal', items: ['TUNE-03', 'FILT-20'] },
  { title: 'Walk-in cooler running warm', type: 'Emergency', skills: ['refrigeration'], minutes: 150, priority: 'emergency', items: ['DIAG-02', 'TXV-01'] },
  { title: 'Mini-split install, garage conversion', type: 'Installation', skills: ['hvac-install'], minutes: 420, priority: 'normal', items: ['MINI-1Z'] },
  { title: 'Air quality upgrade — UV + media cleaner', type: 'Installation', skills: ['hvac-service'], minutes: 150, priority: 'low', items: ['UV-01', 'IAQ-02'] },
  { title: 'Thermostat reading incorrectly', type: 'Repair', skills: ['controls'], minutes: 60, priority: 'normal', items: ['DIAG-01'] },
  { title: 'No hot water at the tap', type: 'Repair', skills: ['plumbing', 'water-heater'], minutes: 90, priority: 'high', items: ['DIAG-01', 'PLMB-01'] },
  { title: 'Tankless water heater install', type: 'Installation', skills: ['plumbing', 'water-heater'], minutes: 420, priority: 'normal', items: ['WH-TL', 'PERMIT-01'] },
  { title: 'Shut-off valve replacement', type: 'Repair', skills: ['plumbing'], minutes: 75, priority: 'normal', items: ['PLMB-01'] },
  { title: 'Gas line pressure test', type: 'Inspection', skills: ['gas-line'], minutes: 90, priority: 'normal', items: ['DIAG-01', 'LABOR-01'] },
  { title: 'Capacitor failure — unit short cycling', type: 'Repair', skills: ['hvac-service', 'electrical'], minutes: 75, priority: 'high', items: ['DIAG-01', 'CAP-60'] },
  { title: 'Blower motor replacement', type: 'Repair', skills: ['hvac-service'], minutes: 150, priority: 'normal', items: ['DIAG-01', 'MOT-BLW'] },
  { title: 'Furnace tune-up before winter', type: 'Maintenance', skills: ['hvac-service'], minutes: 60, priority: 'low', items: ['TUNE-02', 'FILT-20'] },
  { title: 'Condensate drain clogged — water damage risk', type: 'Repair', skills: ['hvac-service'], minutes: 60, priority: 'high', items: ['DIAG-01', 'LABOR-01'] },
  { title: 'Commercial thermostat upgrade', type: 'Installation', skills: ['controls'], minutes: 90, priority: 'low', items: ['TSTAT-02'] },
  { title: 'Refrigerant leak search', type: 'Repair', skills: ['refrigeration'], minutes: 180, priority: 'high', items: ['DIAG-01', 'R410-LB', 'LABOR-01'] },
  { title: 'Warranty compressor claim', type: 'Warranty', skills: ['hvac-service', 'refrigeration'], minutes: 240, priority: 'normal', items: ['LABOR-01'] },
];

const TEAM = [
  { name: 'Dana Whitfield', role: 'admin', color: '#0f4c81', skills: [], email: 'dana@lonestarmech.example' },
  { name: 'Marcus Reed', role: 'dispatcher', color: '#7c3aed', skills: [], email: 'marcus@lonestarmech.example' },
  // Technicians in this trade are generalists with a specialty, not single-skill
  // resources — overlapping skill sets are also what makes auto-dispatch have a
  // real choice to make.
  { name: 'Luis Herrera', role: 'tech', color: '#e11d48', skills: ['hvac-service', 'hvac-install', 'refrigeration', 'electrical', 'controls'], email: 'luis@lonestarmech.example', area: 2 },
  { name: 'Tasha Boone', role: 'tech', color: '#0891b2', skills: ['hvac-service', 'controls', 'electrical', 'refrigeration'], email: 'tasha@lonestarmech.example', area: 6 },
  { name: 'Grant Mitchell', role: 'tech', color: '#16a34a', skills: ['plumbing', 'water-heater', 'gas-line', 'hvac-service'], email: 'grant@lonestarmech.example', area: 9 },
  { name: 'Priya Nandini', role: 'tech', color: '#ea580c', skills: ['hvac-install', 'hvac-service', 'duct-cleaning', 'controls'], email: 'priya@lonestarmech.example', area: 4 },
  { name: 'Wes Okafor', role: 'tech', color: '#4f46e5', skills: ['refrigeration', 'hvac-service', 'controls', 'electrical'], email: 'wes@lonestarmech.example', area: 7 },
  { name: 'Colleen Vasquez', role: 'tech', color: '#db2777', skills: ['hvac-service', 'plumbing', 'water-heater', 'gas-line'], email: 'colleen@lonestarmech.example', area: 10 },
];

function makeAddress(area) {
  return {
    line1: `${intBetween(101, 9899)} ${pick(STREETS)} ${pick(['Dr', 'Ln', 'Rd', 'Ct', 'Trl', 'Way', 'Blvd'])}`,
    line2: '',
    city: area.city,
    state: 'TX',
    postalCode: area.zip,
  };
}

const jitter = (area) => ({
  lat: Math.round((area.lat + between(-0.028, 0.028)) * 100000) / 100000,
  lng: Math.round((area.lng + between(-0.032, 0.032)) * 100000) / 100000,
});

export function seed() {
  state = 42;
  const settings = defaultSettings();
  const now = Date.now();

  // ── Team ────────────────────────────────────────────────────────────────
  const passwordHash = hashPassword('demo1234');
  const users = TEAM.map((member) => {
    const area = AREAS[member.area ?? 3];
    return {
      id: uid(),
      name: member.name,
      email: member.email,
      phone: `(512) 555-0${intBetween(100, 199)}`,
      role: member.role,
      skills: member.skills,
      color: member.color,
      hourlyRateCents: member.role === 'tech' ? intBetween(3200, 4800) * 100 : 0,
      active: true,
      startFromHome: member.role === 'tech' && chance(0.5),
      returnToShop: true,
      homeLocation: member.role === 'tech' ? jitter(area) : null,
      passwordHash,
      createdAt: iso(now - 400 * DAY),
    };
  });
  const techs = users.filter((user) => user.role === 'tech');

  // ── Price book ──────────────────────────────────────────────────────────
  const priceBook = PRICE_BOOK.map(([code, name, category, type, price, cost, minutes, skills, tracked]) => ({
    id: uid(),
    code,
    name,
    description: '',
    category,
    type,
    unit: type === 'labor' ? 'hr' : 'ea',
    unitPriceCents: price,
    costCents: cost,
    taxable: type !== 'labor' && type !== 'fee',
    estimatedMinutes: minutes,
    skillsRequired: skills,
    trackInventory: tracked,
    qtyOnHand: tracked ? intBetween(0, 34) : 0,
    reorderPoint: tracked ? intBetween(4, 10) : 0,
    preferredVendor: tracked ? pick(['Ferguson', 'Johnstone Supply', 'Watsco', 'SupplyHouse']) : '',
    active: true,
    createdAt: iso(now - 380 * DAY),
  }));
  const itemByCode = new Map(priceBook.map((item) => [item.code, item]));

  // ── Customers, properties, equipment ────────────────────────────────────
  const customers = [];
  const properties = [];
  const assets = [];

  const makeCustomer = (name, type, company, ageDays) => {
    const area = pick(AREAS);
    const address = makeAddress(area);
    const first = name.split(' ')[0];
    const customer = {
      id: uid(),
      name,
      firstName: first,
      company: company || '',
      type,
      status: chance(0.9) ? 'active' : pick(['lead', 'inactive']),
      email: `${name.toLowerCase().replace(/[^a-z]+/g, '.')}@example.com`,
      phone: `(512) 555-${String(intBetween(1000, 9999)).padStart(4, '0')}`,
      altPhone: '',
      billingAddress: address,
      tags: pickSome(['vip', 'referral-source', 'warranty', 'price-sensitive', 'commercial', 'repeat'], intBetween(0, 2)),
      source: pick(settings.leadSources),
      notes: '',
      marketingOptIn: chance(0.86),
      preferredContact: pick(['email', 'phone', 'text']),
      paymentTermsDays: type === 'commercial' ? 30 : 15,
      taxExempt: type === 'commercial' && chance(0.12),
      createdAt: iso(now - ageDays * DAY),
    };
    customers.push(customer);

    const property = {
      id: uid(),
      customerId: customer.id,
      label: type === 'commercial' ? 'Main location' : 'Home',
      address,
      location: jitter(area),
      gateCode: chance(0.2) ? String(intBetween(1000, 9999)) : '',
      accessNotes: chance(0.25) ? pick(['Dog in back yard — friendly', 'Attic access in hallway closet', 'Park in alley behind unit', 'Call before arrival, works nights']) : '',
      notes: '',
      squareFeet: type === 'commercial' ? intBetween(2400, 18000) : intBetween(1100, 4200),
      yearBuilt: intBetween(1962, 2021),
      createdAt: customer.createdAt,
    };
    properties.push(property);

    const equipmentCount = type === 'commercial' ? intBetween(2, 5) : intBetween(1, 2);
    for (let i = 0; i < equipmentCount; i += 1) {
      const installedYearsAgo = intBetween(1, 18);
      assets.push({
        id: uid(),
        customerId: customer.id,
        propertyId: property.id,
        type: type === 'commercial'
          ? pick(['Rooftop unit', 'Split system', 'Walk-in cooler', 'Water heater', 'Make-up air unit'])
          : pick(['Split system', 'Furnace', 'Water heater', 'Mini-split', 'Heat pump']),
        make: pick(['Trane', 'Carrier', 'Lennox', 'Goodman', 'Rheem', 'American Standard', 'Daikin', 'Bryant']),
        model: `${pick(['XR', 'XV', 'GS', 'RA', 'SL'])}${intBetween(13, 20)}-${intBetween(24, 60)}`,
        serial: `${pick(['A', 'B', 'W', 'M'])}${intBetween(10000000, 99999999)}`,
        installedAt: iso(now - installedYearsAgo * 365 * DAY),
        warrantyExpiresAt: iso(now - installedYearsAgo * 365 * DAY + 10 * 365 * DAY),
        filterSize: pick(['16x25x1', '20x25x1', '20x25x4', '16x20x1']),
        tonnage: pick(['2', '2.5', '3', '3.5', '4', '5']),
        location: pick(['Attic', 'Garage', 'Closet', 'Roof', 'Side yard', 'Mechanical room']),
        notes: '',
        createdAt: property.createdAt,
      });
    }
    return customer;
  };

  for (const [name, type] of COMPANIES) makeCustomer(name, type, name, intBetween(120, 900));
  for (let i = 0; i < 40; i += 1) {
    makeCustomer(`${pick(FIRST)} ${pick(LAST)}`, 'residential', '', intBetween(40, 800));
  }
  // A handful of genuinely new customers, so "new in the last 30 days" is not zero.
  for (let i = 0; i < 5; i += 1) {
    makeCustomer(`${pick(FIRST)} ${pick(LAST)}`, 'residential', '', intBetween(1, 29));
  }

  const propertyFor = (customerId) => properties.find((property) => property.customerId === customerId);

  // ── Work orders ─────────────────────────────────────────────────────────
  const jobs = [];
  let jobNumber = 3000;
  let estimateNumber = 1000;
  let invoiceNumber = 2000;

  const buildLineItems = (codes, { markup = 1 } = {}) =>
    codes.map((code) => {
      const item = itemByCode.get(code);
      const quantity = item.type === 'material' && item.code.startsWith('R') ? intBetween(2, 6) : 1;
      return {
        id: uid(),
        itemId: item.id,
        code: item.code,
        name: item.name,
        description: '',
        type: item.type,
        quantity,
        unit: item.unit,
        unitPriceCents: Math.round(item.unitPriceCents * markup),
        costCents: item.costCents,
        taxable: item.taxable,
        estimatedMinutes: item.estimatedMinutes,
        optional: false,
      };
    });

  const makeJob = (customer, template, scheduledStart, status, assigned) => {
    jobNumber += 1;
    const property = propertyFor(customer.id);
    const lineItems = buildLineItems(template.items);
    const job = {
      id: uid(),
      number: `WO-${jobNumber}`,
      customerId: customer.id,
      propertyId: property?.id || null,
      estimateId: null,
      agreementId: null,
      title: template.title,
      description: '',
      jobType: template.type,
      priority: template.priority,
      status,
      scheduledStart,
      durationMinutes: template.minutes,
      arrivalWindowId: null,
      arrivalWindow: '',
      windowStart: null,
      windowEnd: null,
      assignedTo: assigned,
      skillsRequired: template.skills,
      lineItems,
      taxRate: customer.taxExempt ? 0 : settings.billing.taxRate,
      discount: null,
      internalNotes: '',
      customerNotes: '',
      checklist: [],
      timeEntries: [],
      notes: [],
      photos: [],
      automationLog: [],
      createdBy: users[1].id,
      createdAt: iso(new Date(scheduledStart || Date.now()).getTime() - intBetween(1, 9) * DAY),
      completedAt: null,
    };

    if (['completed', 'invoiced'].includes(status)) {
      const end = new Date(scheduledStart).getTime() + template.minutes * 60000;
      job.completedAt = iso(end);
      job.startedAt = scheduledStart;
      job.timeEntries = assigned.map((userId) => ({
        id: uid(),
        userId,
        minutes: Math.round(template.minutes * between(0.8, 1.25)),
        kind: 'labor',
        note: '',
        at: scheduledStart,
      }));
      job.signature = { name: customer.name, signedAt: job.completedAt, image: '' };
    }
    jobs.push(job);
    return job;
  };

  const eligibleTechs = (skills) => {
    const matched = techs.filter((tech) => skills.every((skill) => tech.skills.includes(skill)));
    return matched.length ? matched : techs;
  };

  /**
   * Real customer bases are not uniform. Roughly a quarter of these customers
   * went quiet more than four months ago and a handful never booked at all —
   * which is exactly the cohort the win-back and maintenance-reminder campaigns
   * are meant to find. Without that split, every marketing segment matches
   * everyone and the feature looks like it does nothing.
   */
  const lapsedCount = Math.round(customers.length * 0.26);
  const neverBookedCount = 4;
  const lapsedCustomers = customers.slice(0, lapsedCount);
  const currentCustomers = customers.slice(lapsedCount, customers.length - neverBookedCount);

  const customerForJob = (daysBack) => {
    // Only lapsed customers appear in the older half of the history.
    if (daysBack > 130) return chance(0.55) ? pick(lapsedCustomers) : pick(currentCustomers);
    return pick(currentCustomers);
  };

  // Six months of history — this is what makes the reports meaningful.
  for (let daysBack = 182; daysBack > 0; daysBack -= 1) {
    const date = new Date(now - daysBack * DAY);
    const weekday = date.getDay();
    if (weekday === 0 || weekday === 6) continue;
    const jobsToday = intBetween(3, 8);
    for (let i = 0; i < jobsToday; i += 1) {
      const template = pick(JOB_TEMPLATES);
      const customer = customerForJob(daysBack);
      const tech = pick(eligibleTechs(template.skills));
      const start = new Date(date);
      start.setHours(intBetween(8, 15), pick([0, 30]), 0, 0);
      makeJob(customer, template, iso(start), chance(0.86) ? 'invoiced' : 'completed', [tech.id]);
    }
  }

  // Today and the next three weeks. Upcoming work is generated per technician —
  // a real board has each tech carrying a full route, and a route only shows the
  // value of optimization when it has enough stops to sequence badly.
  for (let daysAhead = 0; daysAhead <= 21; daysAhead += 1) {
    const date = new Date(now + daysAhead * DAY);
    const weekday = date.getDay();
    if (weekday === 0 || weekday === 6) continue;

    for (const tech of techs) {
      // The book thins out the further ahead you look, as it does in practice.
      const count = daysAhead === 0 ? intBetween(4, 6) : Math.max(0, intBetween(2, 5) - Math.floor(daysAhead / 7));
      // Start times are deliberately not in geographic order, so the optimizer
      // has real crossing-path waste to remove.
      const slots = pickSome([8, 9, 10, 11, 12, 13, 14, 15, 16], count).sort(() => rand() - 0.5);

      // Fill the day by available minutes, not by job count — otherwise a tech
      // can end up with three all-day installs booked on the same nine-hour day
      // and every utilization bar reads as over capacity.
      let bookedMinutes = 0;
      const capacityMinutes = 9 * 60;

      for (const hour of slots) {
        const eligible = JOB_TEMPLATES.filter(
          (item) =>
            item.skills.every((skill) => tech.skills.includes(skill)) &&
            bookedMinutes + item.minutes <= capacityMinutes,
        );
        if (!eligible.length) break;

        const template = pick(eligible);
        bookedMinutes += template.minutes;
        const customer = pick(currentCustomers);
        const start = new Date(date);
        start.setHours(hour, pick([0, 30]), 0, 0);

        let status = 'scheduled';
        if (daysAhead === 0) {
          const nowHour = new Date().getHours();
          if (hour < nowHour - 2) status = chance(0.75) ? 'completed' : 'in_progress';
          else if (hour <= nowHour) status = pick(['en_route', 'in_progress', 'dispatched']);
        }
        makeJob(customer, template, iso(start), status, [tech.id]);
      }
    }
  }

  // A backlog of unscheduled work, so auto-dispatch has something to chew on.
  for (let i = 0; i < 9; i += 1) {
    const template = pick(JOB_TEMPLATES);
    makeJob(pick(customers), template, null, 'unscheduled', []);
  }

  // ── Estimates ───────────────────────────────────────────────────────────
  const estimates = [];
  const bigTemplates = JOB_TEMPLATES.filter((template) => template.minutes >= 150);
  for (let i = 0; i < 26; i += 1) {
    const customer = pick(customers);
    const template = pick(bigTemplates);
    const createdDaysAgo = intBetween(1, 90);
    const status = pick(['draft', 'sent', 'sent', 'approved', 'approved', 'declined']);
    estimateNumber += 1;

    const lineItems = buildLineItems(template.items);
    const estimate = {
      id: uid(),
      number: `EST-${estimateNumber}`,
      customerId: customer.id,
      propertyId: propertyFor(customer.id)?.id || null,
      title: template.title,
      summary: 'Scope reviewed on site. Pricing includes materials, labor, permits, and haul-away of the old equipment.',
      status,
      lineItems,
      taxRate: customer.taxExempt ? 0 : settings.billing.taxRate,
      discount: chance(0.2) ? { type: 'percent', value: 10, reason: 'Seasonal promotion' } : null,
      optionGroups: chance(0.4)
        ? [
            { id: uid(), name: 'Better — higher efficiency', selected: false, lineItems: buildLineItems(['SYS-5T']) },
            { id: uid(), name: 'Add indoor air quality package', selected: false, lineItems: buildLineItems(['UV-01']) },
          ]
        : [],
      validUntil: iso(now - createdDaysAgo * DAY + 30 * DAY),
      terms: settings.billing.invoiceFooter,
      depositPercent: 25,
      automationLog: [],
      createdBy: users[1].id,
      createdAt: iso(now - createdDaysAgo * DAY),
      sentAt: status === 'draft' ? null : iso(now - (createdDaysAgo - 1) * DAY),
      decidedAt: ['approved', 'declined'].includes(status) ? iso(now - intBetween(1, createdDaysAgo) * DAY) : null,
    };
    if (status === 'declined') estimate.declineReason = pick(['Went with another contractor', 'Postponed to next year', 'Price too high']);
    estimates.push(estimate);
  }

  // ── Invoices & payments ─────────────────────────────────────────────────
  const invoices = [];
  for (const job of jobs.filter((item) => item.status === 'invoiced')) {
    invoiceNumber += 1;
    const customer = customers.find((item) => item.id === job.customerId);
    const issued = new Date(job.completedAt).getTime() + DAY;
    const termsDays = customer.paymentTermsDays;
    const totals = computeTotals(job.lineItems, { taxRate: job.taxRate, discount: job.discount });

    const invoice = {
      id: uid(),
      number: `INV-${invoiceNumber}`,
      customerId: job.customerId,
      jobId: job.id,
      propertyId: job.propertyId,
      status: 'sent',
      lineItems: job.lineItems,
      taxRate: job.taxRate,
      discount: job.discount,
      payments: [],
      notes: '',
      footer: settings.billing.invoiceFooter,
      issuedAt: iso(issued),
      sentAt: iso(issued),
      dueDate: iso(issued + termsDays * DAY),
      paymentTermsDays: termsDays,
      automationLog: [],
      createdBy: users[1].id,
      createdAt: iso(issued),
    };

    // Most invoices get paid; a realistic tail does not, which is what makes the
    // A/R aging report worth looking at.
    const roll = rand();
    if (roll < 0.78) {
      invoice.payments.push({
        id: uid(),
        amountCents: totals.total,
        method: pick(['card', 'card', 'ach', 'check', 'cash', 'financing']),
        reference: `REF-${intBetween(100000, 999999)}`,
        note: '',
        receivedAt: iso(issued + intBetween(0, termsDays + 4) * DAY),
        recordedBy: users[0].id,
      });
      invoice.status = 'paid';
    } else if (roll < 0.87) {
      invoice.payments.push({
        id: uid(),
        amountCents: Math.round(totals.total * between(0.25, 0.6)),
        method: pick(['card', 'check']),
        reference: `REF-${intBetween(100000, 999999)}`,
        note: 'Partial payment',
        receivedAt: iso(issued + intBetween(2, termsDays) * DAY),
        recordedBy: users[0].id,
      });
      invoice.status = 'partial';
    }
    invoice.totalCents = totals.total;
    invoice.balanceCents = totals.total - invoice.payments.reduce((sum, payment) => sum + payment.amountCents, 0);
    invoices.push(invoice);
  }

  // ── Service agreements ──────────────────────────────────────────────────
  const agreements = [];
  for (const customer of pickSome(customers, 16)) {
    const frequency = customer.type === 'commercial' ? 'quarterly' : 'semiannual';
    const startsAt = now - intBetween(30, 330) * DAY;
    agreements.push({
      id: uid(),
      number: `SA-${500 + agreements.length + 1}`,
      customerId: customer.id,
      propertyId: propertyFor(customer.id)?.id || null,
      planName: customer.type === 'commercial' ? 'Commercial Care Plan' : 'Comfort Club',
      frequency,
      visitsPerYear: frequency === 'quarterly' ? 4 : 2,
      annualPriceCents: customer.type === 'commercial' ? intBetween(1200, 3600) * 100 : intBetween(219, 449) * 100,
      billingCycle: pick(['annual', 'monthly']),
      discountPercent: 15,
      benefits: ['Priority scheduling', '15% off repairs', 'No overtime charges', 'Annual filter allowance'],
      status: chance(0.9) ? 'active' : 'paused',
      startsAt: iso(startsAt),
      renewsAt: iso(startsAt + 365 * DAY),
      nextServiceDate: iso(now + intBetween(-20, 120) * DAY),
      lastServiceDate: iso(startsAt + 30 * DAY),
      automationLog: [],
      createdAt: iso(startsAt),
    });
  }

  // ── Marketing ───────────────────────────────────────────────────────────
  const campaigns = [];
  const emails = [];

  const campaignDefs = [
    {
      name: 'Spring AC tune-up push',
      templateId: 'tpl-maintenance-due',
      segment: { match: 'all', rules: [{ field: 'daysSinceService', op: 'gt', value: 180 }, { field: 'marketingOptIn', op: 'is_true', value: '' }] },
      daysAgo: 34,
      openRate: 0.42,
      clickRate: 0.11,
    },
    {
      name: 'Win back 2023 customers',
      templateId: 'tpl-winback',
      segment: { match: 'all', rules: [{ field: 'daysSinceService', op: 'gt', value: 365 }] },
      daysAgo: 12,
      openRate: 0.31,
      clickRate: 0.07,
    },
    {
      name: 'Comfort Club membership invite',
      templateId: 'tpl-maintenance-due',
      segment: { match: 'all', rules: [{ field: 'hasAgreement', op: 'is_false', value: '' }, { field: 'jobCount', op: 'gte', value: 2 }] },
      daysAgo: 61,
      openRate: 0.38,
      clickRate: 0.14,
    },
  ];

  for (const def of campaignDefs) {
    const template = EMAIL_TEMPLATES.find((item) => item.id === def.templateId);
    const campaign = {
      id: uid(),
      name: def.name,
      subject: template.subject,
      preheader: '',
      body: template.body,
      segment: def.segment,
      scheduledFor: null,
      unknownMergeFields: [],
      status: 'sent',
      createdBy: users[0].id,
      createdAt: iso(now - (def.daysAgo + 2) * DAY),
      sentAt: iso(now - def.daysAgo * DAY),
    };
    campaigns.push(campaign);

    const recipients = customers.filter((customer) => customer.marketingOptIn && customer.email).slice(0, intBetween(18, 34));
    for (const customer of recipients) {
      const context = buildMergeContext({ company: settings.company, customer });
      const sentAt = now - def.daysAgo * DAY;
      const opened = chance(def.openRate);
      const clicked = opened && chance(def.clickRate / Math.max(0.01, def.openRate));
      emails.push({
        id: uid(),
        to: customer.email,
        toName: customer.name,
        subject: render(template.subject, context),
        html: wrapEmail(settings.company, render(template.body, context)),
        text: '',
        kind: 'campaign',
        campaignId: campaign.id,
        customerId: customer.id,
        relatedType: null,
        relatedId: null,
        status: 'sent',
        trackingToken: uid().slice(0, 24),
        queuedAt: iso(sentAt),
        sentAt: iso(sentAt),
        openedAt: opened ? iso(sentAt + intBetween(1, 40) * 3600000) : null,
        clickedAt: clicked ? iso(sentAt + intBetween(2, 48) * 3600000) : null,
        opens: opened ? intBetween(1, 4) : 0,
        clicks: clicked ? 1 : 0,
        error: null,
      });
    }
  }

  campaigns.push({
    id: uid(),
    name: 'Fall furnace safety check (draft)',
    subject: '{{customer.firstName|Neighbor}}, is your heat ready for the first cold night?',
    preheader: 'Book a safety inspection before the rush',
    body: EMAIL_TEMPLATES[0].body,
    segment: { match: 'all', rules: [{ field: 'equipmentTypes', op: 'includes', value: 'Furnace' }] },
    scheduledFor: null,
    unknownMergeFields: [],
    status: 'draft',
    createdBy: users[0].id,
    createdAt: iso(now - 3 * DAY),
    sentAt: null,
  });

  // ── Activity feed ───────────────────────────────────────────────────────
  const activity = jobs
    .filter((job) => job.completedAt)
    .slice(-14)
    .map((job) => ({
      id: uid(),
      type: 'job.status',
      message: `${job.number} → completed`,
      jobId: job.id,
      customerId: job.customerId,
      at: job.completedAt,
    }))
    .sort((a, b) => new Date(b.at) - new Date(a.at));

  replaceAll({
    settings,
    users,
    customers,
    properties,
    assets,
    priceBook,
    estimates,
    jobs,
    invoices,
    agreements,
    campaigns,
    emails,
    automations: [],
    activity,
    sessions: [],
  });

  return {
    users: users.length,
    customers: customers.length,
    properties: properties.length,
    assets: assets.length,
    jobs: jobs.length,
    estimates: estimates.length,
    invoices: invoices.length,
    agreements: agreements.length,
    campaigns: campaigns.length,
    emails: emails.length,
  };
}

// `npm run seed` — regenerate the demo company from scratch.
if (process.argv[1] && process.argv[1].endsWith('seed.js')) {
  const counts = seed();
  flush();
  console.log(`Seeded demo data into ${DATA_DIR}`);
  for (const [key, value] of Object.entries(counts)) console.log(`  ${String(value).padStart(5)}  ${key}`);
  console.log('\n  Sign in with dana@lonestarmech.example / demo1234');
}
