/**
 * GET /liquidity-pools?reserves=... (issue #1375)
 *
 * The router is mounted on a minimal Express app with the real error handler,
 * so these tests exercise only the liquidity pool routes and Horizon is fully
 * mocked.
 */
const express = require("express");
const request = require("supertest");
const { Asset } = require("@stellar/stellar-sdk");
const { server } = require("../src/config/stellar");
const cacheService = require("../src/services/cache");
const liquidityPoolRouter = require("../src/routes/liquidityPool");
const errorHandler = require("../src/middleware/errorHandler");

jest.mock("../src/config/stellar", () => {
  const originalModule = jest.requireActual("../src/config/stellar");
  return {
    ...originalModule,
    server: {
      liquidityPools: jest.fn(),
      trades: jest.fn(),
    },
  };
});

const USDC_ISSUER = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN";
const YXLM_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const USDC = `USDC:${USDC_ISSUER}`;

function buildApp() {
  const app = express();
  app.use("/liquidity-pools", liquidityPoolRouter);
  app.use(errorHandler);
  return app;
}

function poolRecord(id, pagingToken) {
  return {
    id,
    fee_bp: 30,
    total_shares: "100.0000000",
    total_trustlines: 2,
    last_modified_ledger: 42,
    paging_token: pagingToken,
    reserves: [
      { asset: "native", amount: "10" },
      { asset: USDC, amount: "20" },
    ],
  };
}

/**
 * Each server.liquidityPools() call returns a fresh chainable builder.
 * `pages` is consumed in order, one entry per .call().
 */
function mockPools(pages) {
  const builders = [];
  const remaining = [...pages];
  server.liquidityPools.mockImplementation(() => {
    const builder = {
      forAssets: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      order: jest.fn().mockReturnThis(),
      cursor: jest.fn().mockReturnThis(),
      call: jest.fn().mockImplementation(async () => ({
        records: remaining.length ? remaining.shift() : [],
      })),
    };
    builders.push(builder);
    return builder;
  });
  return builders;
}

function assetStrings(builder) {
  return builder.forAssets.mock.calls[0].map((asset) => asset.toString());
}

describe("GET /liquidity-pools?reserves=", () => {
  let app;

  beforeAll(() => {
    app = buildApp();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    cacheService.flush();
  });

  it("filters by a single asset and passes it to Horizon's reserves filter", async () => {
    const builders = mockPools([[poolRecord("pool-1", "pt-1")]]);

    const res = await request(app).get(`/liquidity-pools?reserves=${USDC}`);

    expect(res.statusCode).toBe(200);
    expect(builders).toHaveLength(1);
    expect(builders[0].forAssets).toHaveBeenCalledTimes(1);
    expect(assetStrings(builders[0])).toEqual([USDC]);
    expect(res.body.data.pools[0].poolId).toBe("pool-1");
  });

  it("filters by two assets", async () => {
    const builders = mockPools([[poolRecord("pool-1", "pt-1")]]);

    const res = await request(app).get(`/liquidity-pools?reserves=XLM,${USDC}`);

    expect(res.statusCode).toBe(200);
    expect(assetStrings(builders[0])).toEqual(["native", USDC]);
  });

  it.each(["XLM", "xlm", "native", "XLM:native"])(
    "accepts %s as the native asset",
    async (value) => {
      const builders = mockPools([[poolRecord("pool-1", "pt-1")]]);

      const res = await request(app).get(`/liquidity-pools?reserves=${value}`);

      expect(res.statusCode).toBe(200);
      const [asset] = builders[0].forAssets.mock.calls[0];
      expect(asset).toBeInstanceOf(Asset);
      expect(asset.isNative()).toBe(true);
    },
  );

  it("keeps the case of asset codes (Stellar codes are case-sensitive)", async () => {
    const builders = mockPools([[poolRecord("pool-1", "pt-1")]]);

    const res = await request(app).get(`/liquidity-pools?reserves=yXLM:${YXLM_ISSUER}`);

    expect(res.statusCode).toBe(200);
    expect(assetStrings(builders[0])).toEqual([`yXLM:${YXLM_ISSUER}`]);
  });

  it("keeps the response shape unchanged with the filter", async () => {
    mockPools([[poolRecord("pool-1", "pt-1")]]);
    const filtered = await request(app).get(`/liquidity-pools?reserves=XLM,${USDC}&limit=10`);

    cacheService.flush();
    mockPools([[poolRecord("pool-1", "pt-1")]]);
    const unfiltered = await request(app).get("/liquidity-pools?limit=10");

    expect(filtered.statusCode).toBe(200);
    expect(filtered.body).toEqual(unfiltered.body);
    expect(Object.keys(filtered.body.data).sort()).toEqual(
      ["cursor", "limit", "order", "page", "pools", "total"],
    );
  });

  it("does not call forAssets when the parameter is absent", async () => {
    const builders = mockPools([[poolRecord("pool-1", "pt-1")]]);

    const res = await request(app).get("/liquidity-pools");

    expect(res.statusCode).toBe(200);
    expect(builders[0].forAssets).not.toHaveBeenCalled();
  });

  describe("validation", () => {
    async function expect400(query, messagePart) {
      mockPools([]);
      const res = await request(app).get(`/liquidity-pools?${query}`);
      expect(res.statusCode).toBe(400);
      expect(res.body.success).toBe(false);
      expect(res.body.error.type).toBe("ValidationError");
      expect(res.body.error.field).toBe("reserves");
      if (messagePart) expect(res.body.error.message).toContain(messagePart);
      expect(server.liquidityPools).not.toHaveBeenCalled();
    }

    it("rejects a malformed entry", () =>
      expect400(`reserves=XLM,USDC:not-an-issuer`, "invalid asset"));

    it("rejects an asset code that is too long", () =>
      expect400(`reserves=ABCDEFGHIJKLM:${USDC_ISSUER}`, "invalid asset"));

    it("rejects an empty value", () => expect400("reserves=", "invalid asset"));

    it("rejects an empty entry in the list", () =>
      expect400(`reserves=XLM,`, "invalid asset"));

    it("rejects three or more assets", () =>
      expect400(
        `reserves=XLM,${USDC},yXLM:${YXLM_ISSUER}`,
        "at most 2 assets",
      ));

    it("rejects a duplicate asset", () => expect400(`reserves=${USDC},${USDC}`, "more than once"));

    it("rejects the native asset listed twice in different spellings", () =>
      expect400("reserves=XLM,native", "more than once"));

    it("rejects a repeated reserves parameter", () =>
      expect400(`reserves=XLM&reserves=${USDC}`, "given once"));
  });

  it("applies the filter to page-based pagination as well", async () => {
    const builders = mockPools([
      [poolRecord("pool-1", "pt-1"), poolRecord("pool-2", "pt-2")],
      [poolRecord("pool-3", "pt-3")],
    ]);

    const res = await request(app).get(`/liquidity-pools?reserves=XLM,${USDC}&limit=2&page=2`);

    expect(res.statusCode).toBe(200);
    // One builder to skip page 1, one for page 2; both carry the filter.
    expect(builders).toHaveLength(2);
    for (const builder of builders) {
      expect(assetStrings(builder)).toEqual(["native", USDC]);
    }
    expect(builders[1].cursor).toHaveBeenCalledWith("pt-2");
    expect(res.body.data).toMatchObject({ page: 2, total: 1, cursor: "pt-3" });
    expect(res.body.data.pools[0].poolId).toBe("pool-3");
  });

  it("applies the filter together with cursor pagination", async () => {
    const builders = mockPools([[poolRecord("pool-9", "pt-9")]]);

    const res = await request(app).get(`/liquidity-pools?reserves=${USDC}&cursor=pt-8`);

    expect(res.statusCode).toBe(200);
    expect(assetStrings(builders[0])).toEqual([USDC]);
    expect(builders[0].cursor).toHaveBeenCalledWith("pt-8");
  });

  describe("caching", () => {
    it("keeps separate cache entries for different filters", async () => {
      mockPools([
        [poolRecord("unfiltered", "pt-1")],
        [poolRecord("xlm-only", "pt-2")],
        [poolRecord("xlm-usdc", "pt-3")],
      ]);

      const a = await request(app).get("/liquidity-pools");
      const b = await request(app).get("/liquidity-pools?reserves=XLM");
      const c = await request(app).get(`/liquidity-pools?reserves=XLM,${USDC}`);

      expect([a, b, c].map((r) => r.headers["x-cache"])).toEqual(["MISS", "MISS", "MISS"]);
      expect(a.body.data.pools[0].poolId).toBe("unfiltered");
      expect(b.body.data.pools[0].poolId).toBe("xlm-only");
      expect(c.body.data.pools[0].poolId).toBe("xlm-usdc");
      expect(server.liquidityPools).toHaveBeenCalledTimes(3);
    });

    it("serves a repeated filtered request from the cache", async () => {
      mockPools([[poolRecord("xlm-usdc", "pt-3")]]);

      const first = await request(app).get(`/liquidity-pools?reserves=XLM,${USDC}`);
      const second = await request(app).get(`/liquidity-pools?reserves=XLM,${USDC}`);

      expect(first.headers["x-cache"]).toBe("MISS");
      expect(second.headers["x-cache"]).toBe("HIT");
      expect(second.body.data).toEqual(first.body.data);
      expect(server.liquidityPools).toHaveBeenCalledTimes(1);
    });

    it("treats the same two assets in either order as one cache entry", async () => {
      mockPools([[poolRecord("xlm-usdc", "pt-3")]]);

      await request(app).get(`/liquidity-pools?reserves=XLM,${USDC}`);
      const swapped = await request(app).get(`/liquidity-pools?reserves=${USDC},XLM`);

      expect(swapped.headers["x-cache"]).toBe("HIT");
      expect(server.liquidityPools).toHaveBeenCalledTimes(1);
    });
  });
});
