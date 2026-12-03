import test from "node:test";
import assert from "node:assert/strict";
import { createCustomerSchema, updateCustomerSchema } from "../../src/controller/customer.validation.js";
import { createCustomerService } from "../../src/services/customer.service.js";
import { calculateDistanceMeters, DUPLICATE_CUSTOMER_RADIUS_METERS } from "../../src/utils/geo.utils.js";

test("Customer Validation Schema ownerName Compatibility Tests", async (t) => {
  await t.test("updateCustomerSchema accepts ownerName, maps it to contactName, and strips ownerName", () => {
    const parsed = updateCustomerSchema.parse({
      shopName: "Guru krupa store",
      ownerName: "Suresh Patil",
      phone: "+919876543210",
      address: "Main Road, Diva",
      pincode: "400612",
      district: "Thane",
      state: "Maharashtra",
      active: true,
    });

    assert.equal(parsed.shopName, "Guru krupa store");
    assert.equal(parsed.contactName, "Suresh Patil");
    assert.equal("ownerName" in parsed, false);
  });

  await t.test("createCustomerSchema accepts ownerName when contactName is omitted and maps to contactName", () => {
    const parsed = createCustomerSchema.parse({
      shopName: "New Sai Mart",
      ownerName: "Ramesh Patil",
      phone: "+919876543211",
      categoryId: "11111111-1111-4111-8111-111111111111",
      address: "Market Chowk",
      pincode: "400612",
      state: "Maharashtra",
      district: "Thane",
      village: "Diva",
      noPhotoReason: "Storefront photo captured",
    });

    assert.equal(parsed.contactName, "Ramesh Patil");
    assert.equal("ownerName" in parsed, false);
  });

  await t.test("blocks duplicate customer at same lat/lng even with different name and phone", async () => {
    assert.equal(calculateDistanceMeters({ latitude: 19.2183, longitude: 72.9781 }, { latitude: 19.2183, longitude: 72.9781 }), 0);
    assert.equal(DUPLICATE_CUSTOMER_RADIUS_METERS, 30);

    const fakeDb: any = {
      category: {
        findUnique: async () => ({ id: "11111111-1111-4111-8111-111111111111", active: true }),
      },
      user: {
        findUnique: async () => ({ id: "seller-1", role: "SELLER", active: true, isSeller: false }),
      },
      customer: {
        findFirst: async () => null,
        findMany: async () => [
          {
            id: "cust-existing-1",
            shopName: "Guru Krupa Store",
            phone: "+919876543210",
            village: "Thane",
            district: "Thane",
            latitude: 19.2183,
            longitude: 72.9781,
          },
        ],
      },
    };

    const service = createCustomerService(fakeDb);
    await assert.rejects(
      () =>
        service.create(
          { id: "seller-1", role: "SELLER" },
          {
            shopName: "Different Shop Name",
            contactName: "New Owner",
            phone: "+919111111111",
            categoryId: "11111111-1111-4111-8111-111111111111",
            state: "Maharashtra",
            district: "Thane",
            village: "Thane",
            latitude: 19.2183,
            longitude: 72.9781,
            noPhotoReason: "Test",
          } as any
        ),
      (err: any) => err?.status === 409 && /Guru Krupa Store/.test(err.message) && /use the existing shop/i.test(err.message)
    );
  });

  await t.test("blocks duplicate customer with same normalized contact phone number", async () => {
    const fakeDb: any = {
      category: {
        findUnique: async () => ({ id: "11111111-1111-4111-8111-111111111111", active: true }),
      },
      customer: {
        findFirst: async () => ({
          id: "cust-existing-2",
          shopName: "Sai Store",
          phone: "+919876543210",
          village: "Diva",
          district: "Thane",
        }),
      },
    };

    const service = createCustomerService(fakeDb);
    await assert.rejects(
      () =>
        service.create(
          { id: "seller-1", role: "SELLER" },
          {
            shopName: "Another Shop",
            contactName: "Owner",
            phone: "+919876543210",
            categoryId: "11111111-1111-4111-8111-111111111111",
            state: "Maharashtra",
            district: "Thane",
            village: "Diva",
            noPhotoReason: "Test",
          } as any
        ),
      (err: any) => err?.status === 409 && /Sai Store/.test(err.message) && /use the existing shop/i.test(err.message)
    );
  });
});
