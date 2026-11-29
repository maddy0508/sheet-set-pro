import { describe, expect, it } from 'vitest';
import { fingerprint } from '@/domain/units';
import { BOM, VERIFIED_PROFILE, completeOrderInput, linealBom, orderInput } from './supplier.fixture';
import {
  SUPPLIER_ADAPTERS,
  adapterById,
  buildSupplierOrder,
  formatQuantity,
  type SupplierOrderInput,
} from './supplier';

describe('building a supplier order', () => {
  it('turns the bill of materials into supplier lines', () => {
    const order = buildSupplierOrder(orderInput());
    expect(order.lines.map((line) => line.key)).toEqual(['sheet-3600', 'flashing-ridge', 'fasteners']);
    const sheet = order.lines[0];
    expect(sheet.lengthMm).toBe(3600);
    expect(sheet.quantityMicro).toBe(16_000_000);
    expect(sheet.quantity).toBe('16');
    expect(sheet.unit).toBe('ea');
    const flashing = order.lines[1];
    expect(flashing.lengthMm).toBeNull();
    expect(flashing.totalLengthMm).toBe(12_000);
    expect(flashing.quantity).toBe('12.000');
    expect(flashing.unit).toBe('m');
  });

  it('states the product specification a supplier needs to fill the order', () => {
    const order = buildSupplierOrder(orderInput());
    expect(order.product).toMatchObject({
      manufacturer: 'Example Roofing',
      profile: 'Corrugated 0.42',
      material: 'Colorbond steel',
      thickness: '0.42 mm',
      coating: 'Colorbond',
      coverMm: 762,
      maxLengthMm: 6000,
      catalogueRevision: '4',
      verification: 'VERIFIED',
    });
  });

  it('never invents a colour or a required-by date', () => {
    const order = buildSupplierOrder(orderInput());
    expect(order.product.colour).toBeNull();
    expect(order.deliverTo.requiredBy).toBeNull();
    expect(order.placeholders).toContain('Colour is not recorded on this job.');
  });

  it('carries the colour once the operator records one', () => {
    const order = buildSupplierOrder(orderInput({ colour: 'Monument' }));
    expect(order.product.colour).toBe('Monument');
    expect(order.placeholders).not.toContain('Colour is not recorded on this job.');
  });

  it('carries the business the order is issued from, without a supplier to configure', () => {
    const order = buildSupplierOrder(completeOrderInput());
    expect(order.orderedBy.name).toBe("Mitchell's Metal Roofing");
    expect(order.orderedBy.address).toBe('12 Example Road, Bendigo VIC 3550');
    expect(order).not.toHaveProperty('supplier');
    expect(order.placeholders.join(' ')).not.toMatch(/supplier/i);
  });

  it('blocks the order while the specification is unverified', () => {
    const order = buildSupplierOrder(
      completeOrderInput({ profile: { ...VERIFIED_PROFILE, verificationState: 'PARTIAL' } }),
    );
    expect(order.state).toBe('NOT_FOR_MANUFACTURE');
    expect(order.blockers).toContain('Product specification is not verified.');
    expect(order.heading).toBe('MATERIAL ORDER — NOT FOR MANUFACTURE');
  });

  it('blocks the order while the bill of materials is incomplete', () => {
    const order = buildSupplierOrder(
      completeOrderInput({ bom: { ...BOM, incomplete: true, warnings: ['Fixing rule is not configured.'] } }),
    );
    expect(order.state).toBe('NOT_FOR_MANUFACTURE');
    expect(order.blockers).toContain('Fixing rule is not configured.');
  });

  it('blocks the order while order-grade conditions are outstanding', () => {
    const order = buildSupplierOrder(completeOrderInput({ orderBlockers: ['No verified control dimension.'] }));
    expect(order.state).toBe('NOT_FOR_MANUFACTURE');
    expect(order.blockers).toContain('No verified control dimension.');
  });

  it('is ready only when the specification, the BOM and the order-grade gates all pass', () => {
    const order = buildSupplierOrder(completeOrderInput());
    expect(order.state).toBe('READY');
    expect(order.heading).toBe('MATERIAL ORDER');
    expect(order.blockers).toEqual([]);
    expect(order.placeholders).toEqual([]);
  });

  it('carries the calculation revision the order was built from', () => {
    const order = buildSupplierOrder(orderInput());
    expect(order.provenance).toMatchObject({
      bomFingerprint: fingerprint(BOM.lines),
      calcInputFingerprint: 'in-abc',
      calcOutputFingerprint: 'out-def',
      engineVersion: '1.0.0',
      totalSheets: 16,
      totalSheetLengthMm: 57_600,
      recordType: 'TEST',
    });
  });

  it('fingerprints the content that is supplied, not the moment it was generated', () => {
    const first = buildSupplierOrder(orderInput());
    const second = buildSupplierOrder(orderInput({ number: 'SO-0002', generatedAt: '2027-01-01T00:00:00.000Z' }));
    expect(second.fingerprint).toBe(first.fingerprint);
  });

  it('changes the fingerprint when a supplied quantity changes', () => {
    const first = buildSupplierOrder(orderInput());
    const changed = buildSupplierOrder(
      orderInput({
        bom: { ...BOM, lines: [{ ...BOM.lines[0], quantityMicro: 17_000_000 }, ...BOM.lines.slice(1)] },
      }),
    );
    expect(changed.fingerprint).not.toBe(first.fingerprint);
  });

  it('changes the fingerprint when the product changes', () => {
    const first = buildSupplierOrder(orderInput());
    const changed = buildSupplierOrder(orderInput({ profile: { ...VERIFIED_PROFILE, revision: '5' } }));
    expect(changed.fingerprint).not.toBe(first.fingerprint);
  });

  it('refuses to build an order when the layout did not produce sheets', () => {
    const order = buildSupplierOrder(
      orderInput({ layout: { ok: false, code: 'RULE_MISSING', reason: 'Effective cover width is not configured.' } }),
    );
    expect(order.state).toBe('NOT_FOR_MANUFACTURE');
    expect(order.blockers).toContain('Effective cover width is not configured.');
    expect(order.lines.filter((line) => line.kind === 'sheet')).toEqual([]);
  });
});

describe('lineal quantities', () => {
  const cases: [number, string][] = [
    [3_400, '3.400'],
    [3_450, '3.450'],
    [3_550, '3.550'],
    [7_250, '7.250'],
  ];

  for (const [millimetres, expected] of cases) {
    it(`keeps ${millimetres} mm as ${expected} m rather than rounding to whole metres`, () => {
      const order = buildSupplierOrder(orderInput({ bom: linealBom([millimetres / 1000]) }));
      const flashing = order.lines.find((line) => line.kind === 'flashing');
      expect(flashing?.totalLengthMm).toBe(millimetres);
      expect(flashing?.quantityMicro).toBe(millimetres * 1000);
      expect(formatQuantity(flashing!)).toBe(`${expected} m`);
      const csv = adapterById('generic').csv(order);
      expect(csv).toContain(`"${expected}","m"`);
    });
  }

  it('keeps a whole-metre quantity exact', () => {
    const order = buildSupplierOrder(orderInput());
    const flashing = order.lines.find((line) => line.kind === 'flashing');
    expect(formatQuantity(flashing!)).toBe('12.000 m');
  });

  it('reports a zero quantity as zero, not as missing', () => {
    const order = buildSupplierOrder(orderInput({ bom: linealBom([0]) }));
    const flashing = order.lines.find((line) => line.kind === 'flashing');
    expect(flashing?.totalLengthMm).toBe(0);
    expect(formatQuantity(flashing!)).toBe('0.000 m');
    expect(order.state).toBe('DETAILS_INCOMPLETE');
  });

  it('keeps a large lineal quantity exact', () => {
    const order = buildSupplierOrder(orderInput({ bom: linealBom([1_234.567]) }));
    const flashing = order.lines.find((line) => line.kind === 'flashing');
    expect(flashing?.totalLengthMm).toBe(1_234_567);
    expect(formatQuantity(flashing!)).toBe('1234.567 m');
  });

  it('refuses a non-finite quantity rather than writing it into an order', () => {
    // The fingerprint refuses non-finite numbers outright, so a broken BOM cannot be
    // exported as though it were a calculation result.
    expect(() =>
      buildSupplierOrder(
        orderInput({
          bom: { ...BOM, lines: [{ ...BOM.lines[1], quantityMicro: Number.NaN }, ...BOM.lines.slice(2)] },
        }),
      ),
    ).toThrow(/non-finite|finite/i);
  });

  it('marks a negative quantity and refuses to call the order manufacturable', () => {
    const order = buildSupplierOrder(
      orderInput({ bom: { ...BOM, lines: [{ ...BOM.lines[1], quantityMicro: -3_450_000 }] } }),
    );
    expect(order.state).toBe('NOT_FOR_MANUFACTURE');
    expect(order.blockers.join(' ')).toMatch(/invalid quantity/i);
    expect(order.lines[0].note).toMatch(/invalid quantity/i);
    expect(order.lines[0].quantityMicro).toBe(0);
  });
});

describe('order state', () => {
  it('is DETAILS_INCOMPLETE when manufacturing passes but an order detail is missing', () => {
    const order = buildSupplierOrder(orderInput());
    expect(order.blockers).toEqual([]);
    expect(order.state).toBe('DETAILS_INCOMPLETE');
    expect(order.heading).toBe('MATERIAL ORDER — DETAILS INCOMPLETE');
    expect(order.placeholders).toContain('Colour is not recorded on this job.');
    expect(order.placeholders).toContain('Required-by date is not recorded on this job.');
    expect(order.placeholders).toContain('Business address is not confirmed.');
  });

  it('is NOT_FOR_MANUFACTURE when the manufacturing gate fails, whatever the details say', () => {
    const order = buildSupplierOrder(
      completeOrderInput({ orderBlockers: ['Measurement is estimate grade.'] }),
    );
    expect(order.placeholders).toEqual([]);
    expect(order.state).toBe('NOT_FOR_MANUFACTURE');
    expect(order.heading).toBe('MATERIAL ORDER — NOT FOR MANUFACTURE');
  });

  it('never reports READY while any order detail is missing', () => {
    const complete = completeOrderInput();
    const withoutAddress = buildSupplierOrder({
      ...complete,
      company: { ...complete.company, address: null },
    });
    expect(withoutAddress.state).toBe('DETAILS_INCOMPLETE');

    const withoutColour = buildSupplierOrder({ ...complete, colour: null });
    expect(withoutColour.state).toBe('DETAILS_INCOMPLETE');

    const withoutDate = buildSupplierOrder({ ...complete, requiredBy: null });
    expect(withoutDate.state).toBe('DETAILS_INCOMPLETE');
  });

  it('derives the state from the conditions, never from a label passed in', () => {
    const input = completeOrderInput();
    const order = buildSupplierOrder(input);
    expect(order.state).toBe('READY');
    expect(Object.keys(input)).not.toContain('status');
    expect(Object.keys(input)).not.toContain('state');
  });
});

describe('supplier adapters', () => {
  it('offers more than one output shape', () => {
    expect(SUPPLIER_ADAPTERS.length).toBeGreaterThan(1);
    expect(adapterById('generic').id).toBe('generic');
    expect(adapterById('cut-list').id).toBe('cut-list');
  });

  it('falls back to the generic adapter for an unknown supplier format', () => {
    expect(adapterById('nope').id).toBe('generic');
  });

  it('writes a structured CSV with a header and one row per line', () => {
    const order = buildSupplierOrder(completeOrderInput());
    const csv = adapterById('generic').csv(order);
    const rows = csv.trim().split('\n');
    expect(rows).toHaveLength(order.lines.length + 1);
    expect(rows[0]).toBe(
      '"Item","Category","Description","Material","Thickness","Colour","Cut length (mm)","Quantity","Unit","Verified","Note"',
    );
    expect(rows[1]).toContain('"3600"');
    expect(rows[1]).toContain('"16"');
    expect(rows[2]).toContain('"12.000"');
  });

  it('quotes and escapes cells that contain separators', () => {
    const order = buildSupplierOrder(
      orderInput({
        bom: {
          ...BOM,
          lines: [{ ...BOM.lines[0], description: 'Sheet, 0.42 "Colorbond"' }, ...BOM.lines.slice(1)],
        },
      }),
    );
    const csv = adapterById('generic').csv(order);
    expect(csv).toContain('"Sheet, 0.42 ""Colorbond"""');
  });

  it('identifies every row of the cut list, with a unit on every quantity', () => {
    const order = buildSupplierOrder(completeOrderInput());
    const rows = adapterById('cut-list').csv(order).trim().split('\n');
    expect(rows[0]).toBe('"Item","Category","Description","Length (mm)","Quantity","Unit","Verified"');
    const body = rows.slice(1).map((row) => row.split(','));
    expect(body).toHaveLength(order.lines.length);
    for (const cells of body) {
      expect(cells[0]).toMatch(/^".+"$/);
      expect(cells[1]).toMatch(/^"(sheet|flashing|fastener)""?$/);
      expect(cells[4]).toMatch(/^".+"$/);
      expect(cells[5]).toMatch(/^"(ea|m)"$/);
    }
    expect(rows[1]).toBe('"Corrugated 0.42 sheet — 3600 mm","sheet","Cut to 3600 mm","3600","16","ea","Yes"');
    expect(rows[2]).toBe('"Ridge flashing","flashing","Lineal metres of finished run · Total 12000 mm","12000","12.000","m","Yes"');
    expect(rows[3]).toContain('"Roofing fasteners","fastener"');
    expect(rows[3]).toContain('"288","ea"');
  });

  it('writes a cut list for a sheet-only order with no other sections', () => {
    const order = buildSupplierOrder(completeOrderInput({ bom: { ...BOM, lines: [BOM.lines[0]] } }));
    const rows = adapterById('cut-list').csv(order).trim().split('\n');
    expect(rows).toHaveLength(2);
    expect(rows[1]).toContain('"3600"');
  });

  it('marks a sheet whose cut length is missing instead of writing a bare quantity', () => {
    const order = buildSupplierOrder(
      completeOrderInput({ bom: { ...BOM, lines: [{ ...BOM.lines[0], lengthMm: undefined }, ...BOM.lines.slice(1)] } }),
    );
    const rows = adapterById('cut-list').csv(order).trim().split('\n');
    expect(rows[1]).toContain('"Cut length not recorded"');
    expect(rows[1]).toContain('"16","ea"');
  });

  it('writes a header and nothing else for an empty bill of materials', () => {
    const order = buildSupplierOrder(completeOrderInput({ bom: { ...BOM, lines: [] } }));
    const rows = adapterById('cut-list').csv(order).trim().split('\n');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain('"Item"');
  });

  it('stamps a blocked order in the CSV so it cannot pass as confirmed', () => {
    const order = buildSupplierOrder(
      completeOrderInput({ profile: { ...VERIFIED_PROFILE, verificationState: 'PLACEHOLDER' } }),
    );
    const csv = adapterById('generic').csv(order);
    expect(csv).toContain('NOT FOR MANUFACTURE');
  });

  it('stamps an order with missing details so it cannot pass as complete', () => {
    const order = buildSupplierOrder(orderInput());
    const generic = adapterById('generic').csv(order);
    expect(generic).toContain('DETAILS INCOMPLETE');
    expect(generic).not.toContain('NOT FOR MANUFACTURE');
    const cutList = adapterById('cut-list').csv(order);
    expect(cutList.split('\n')[0]).toContain('DETAILS INCOMPLETE');
  });
});
