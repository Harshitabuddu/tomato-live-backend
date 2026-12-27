# Tomato Live — Benchmark Report

## 1. Overview

This document records the results of the G2 load and concurrency simulation performed against the Tomato Live backend.

The benchmark exercises the complete order lifecycle, including order creation, payment confirmation, restaurant acceptance, rider dispatch, pickup, and delivery.

## 2. Test Configuration

| Parameter | Configuration |
|---|---:|
| Orders requested | 300 |
| Moving riders | 100 |
| Rider capacity | 2 |
| Restaurants | 12 |
| Customers | 40 |
| Concurrent order wave size | 25 |
| Dispatch concurrency | 32 |
| Dispatch polling interval | 50 ms |
| Rider location ping interval | 800 ms |
| Batching | Enabled |
| Rate limiting | Disabled |
| Database | In-memory SQLite |
| Server | Local in-process Node.js instance |

The simulation uses accelerated location updates and an isolated in-memory database. It is intended to validate application behavior and concurrency invariants, not production infrastructure capacity.

## 3. Verified Results

Command:

`npm run simulate:eval`

| Metric | Result |
|---|---:|
| Elapsed time | 4.23 seconds |
| Orders created | 300/300 |
| Successful payments | 300/300 |
| Accepted transitions | 300/300 |
| READY transitions | 300/300 |
| Offers accepted | 300 |
| PICKED_UP transitions | 300 |
| Orders delivered | 300/300 |
| Incomplete deliveries | 0 |
| Location pings sent | 400 |
| Batched offers | 0 |
| Application double assignments | 0 |
| Database double-assignment audit | 0 |
| Over-capacity riders | 0 |
| Healthy invariants | true |
| Recorded failures | 0 |

**Final result: SIMULATION PASSED**

## 4. Order Lifecycle Tested

The simulation exercised the following workflow:

1. Create an order using an idempotency key.
2. Submit a signed payment-success webhook.
3. Move the order to ACCEPTED.
4. Move the order to READY.
5. Dispatch an offer to an available rider.
6. Accept the offer.
7. Move the order to PICKED_UP.
8. Move the order to DELIVERED.

All 300 requested orders completed this workflow successfully.

## 5. Concurrency and Safety Checks

The simulation verified:

- No duplicate rider assignments were detected.
- The database invariant audit reported zero double assignments.
- No rider exceeded their configured capacity.
- All 300 accepted offers resulted in completed deliveries.
- No incomplete deliveries or recorded API workflow failures remained.

## 6. Important Limitations

These results represent a local functional and concurrency simulation.

They do not establish:

- Production capacity for 50,000 orders per day.
- Sustained performance over a 120-second or longer load window.
- Performance with PostgreSQL, Redis, or distributed workers.
- Production network latency or multi-instance behavior.
- Real-world payment-provider performance.

The simulation uses an in-memory SQLite database, accelerated rider location updates, and disabled rate limiting.

The benchmark reported zero batched offers in this particular run. Batching is enabled in the test configuration, but this run does not demonstrate successful batch creation.

## 7. Conclusion

The tested workload completed successfully: 300 orders were created, paid, accepted, assigned, picked up, and delivered.

The application reported zero double assignments, zero over-capacity riders, healthy database invariants, and zero recorded failures.

Further sustained-load and production-infrastructure testing would be required before making production scalability claims.