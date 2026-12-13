import { Inject, Injectable, Logger } from "@nestjs/common"
import { and, desc, eq, inArray, sql } from "drizzle-orm"
import type { CreateBookingInput } from "@pms/contracts"
import type { Database } from "@pms/db"
import {
  bookingEvents,
  bookings,
  channels,
  guests,
  properties,
  roomBlocks,
  roomTypes,
  rooms,
} from "@pms/db"
import { nightsBetween, overlaps, occupyingStatuses } from "@pms/domain"
import { DomainError } from "../common/domain-error"
import { DRIZZLE } from "../db.module"

@Injectable()
export class BookingService {
  private readonly logger = new Logger(BookingService.name)

  constructor(@Inject(DRIZZLE) private readonly db: Database) {}

  async createBooking(input: CreateBookingInput) {
    // Read property and channel before opening the transaction.
    // This avoids acquiring extra database connections while a
    // transaction is already holding one.
    const property = await this.property()

    const channelCode = input.source === "walkin" ? "walkin" : "direct"
    const channel = await this.channel(channelCode)

    if (!channel) {
      throw new DomainError("channel_unknown", "Channel not configured", 500)
    }

    let bookingId: string

    try {
      bookingId = await this.db.transaction(async (tx) => {
        const [guest] = await tx
          .insert(guests)
          .values({
            name: input.guest.name,
            email: input.guest.email ?? null,
            phone: input.guest.phone ?? null,
          })
          .returning()

        // Lock candidate rooms in a consistent order.
        // Concurrent booking requests must wait for these locks.
        const candidates = await tx
          .select()
          .from(rooms)
          .where(
            and(
              eq(rooms.propertyId, property.id),
              eq(rooms.roomTypeId, input.roomTypeId),
              eq(rooms.status, "in_service"),
            ),
          )
          .orderBy(rooms.id)
          .for("update")

        if (candidates.length === 0) {
          throw new DomainError(
            "sold_out",
            "No room of that category is free for those dates",
            409,
          )
        }

        const ids = candidates.map((room) => room.id)

        const stays = await tx
          .select({
            roomId: bookings.roomId,
            checkIn: bookings.checkIn,
            checkOut: bookings.checkOut,
          })
          .from(bookings)
          .where(
            and(
              inArray(bookings.roomId, ids),
              inArray(bookings.status, occupyingStatuses),
            ),
          )

        const blocks = await tx
          .select({
            roomId: roomBlocks.roomId,
            startsOn: roomBlocks.startsOn,
            endsOn: roomBlocks.endsOn,
          })
          .from(roomBlocks)
          .where(inArray(roomBlocks.roomId, ids))

        const wanted = {
          from: input.checkIn,
          to: input.checkOut,
        }

        const room = candidates.find((candidate) => {
          const clash =
            stays.some(
              (stay) =>
                stay.roomId === candidate.id &&
                overlaps(wanted, {
                  from: stay.checkIn,
                  to: stay.checkOut,
                }),
            ) ||
            blocks.some(
              (block) =>
                block.roomId === candidate.id &&
                overlaps(wanted, {
                  from: block.startsOn,
                  to: block.endsOn,
                }),
            )

          return !clash
        })

        if (!room) {
          throw new DomainError(
            "sold_out",
            "No room of that category is free for those dates",
            409,
          )
        }

        const [type] = await tx
          .select()
          .from(roomTypes)
          .where(eq(roomTypes.id, input.roomTypeId))

        const holdExpiresAt = input.hold
          ? new Date(
              Date.now() +
                Number(process.env.HOLD_TTL_MINUTES ?? 30) * 60_000,
            )
          : null

        const [booking] = await tx
          .insert(bookings)
          .values({
            propertyId: property.id,
            roomId: room.id,
            roomTypeId: input.roomTypeId,
            guestId: guest!.id,
            channelId: channel.id,
            checkIn: input.checkIn,
            checkOut: input.checkOut,
            status: input.hold ? "hold" : "confirmed",
            adults: input.adults,
            children: input.children,
            rateCents:
              (type?.baseRateCents ?? 0) *
              nightsBetween(input.checkIn, input.checkOut),
            currency: property.currency,
            holdExpiresAt,
            notes: input.notes ?? null,
          })
          .returning()

        await tx.insert(bookingEvents).values({
          bookingId: booking!.id,
          propertyId: property.id,
          type: "created",
          actor: input.source === "walkin" ? "front-desk" : "channel",
          payload: { status: booking!.status, roomId: room.id },
        })

        return booking!.id
      })
    } catch (error) {
      const dbError = error as {
        code?: string
        cause?: { code?: string }
      }

      if (
        dbError.code === "23P01" ||
        dbError.cause?.code === "23P01"
      ) {
        throw new DomainError(
          "room_unavailable",
          "Room is no longer available for those dates",
          409,
        )
      }

      throw error
    }

    return this.getById(bookingId)
  }

  async list(filters: { from?: string; to?: string; status?: string }) {
    const where = []

    if (filters.status) {
      where.push(eq(bookings.status, filters.status as any))
    }

    if (filters.from && filters.to) {
      where.push(
        sql`daterange(${bookings.checkIn}, ${bookings.checkOut}, '[)')
            && daterange(${filters.from}, ${filters.to}, '[)')`,
      )
    }

    const rows = await this.db
      .select({
        booking: bookings,
        guestName: guests.name,
        roomNumber: rooms.number,
        roomTypeCode: roomTypes.code,
        channelCode: channels.code,
      })
      .from(bookings)
      .innerJoin(guests, eq(guests.id, bookings.guestId))
      .leftJoin(rooms, eq(rooms.id, bookings.roomId))
      .innerJoin(roomTypes, eq(roomTypes.id, bookings.roomTypeId))
      .innerJoin(channels, eq(channels.id, bookings.channelId))
      .where(where.length ? and(...where) : undefined)
      .orderBy(desc(bookings.checkIn))
      .limit(500)

    return rows.map((r) => ({
      ...r.booking,
      guestName: r.guestName,
      roomNumber: r.roomNumber,
      roomTypeCode: r.roomTypeCode,
      channelCode: r.channelCode,
    }))
  }

  async getById(id: string) {
    const [row] = await this.db
      .select({
        booking: bookings,
        guestName: guests.name,
        roomNumber: rooms.number,
        roomTypeCode: roomTypes.code,
        channelCode: channels.code,
      })
      .from(bookings)
      .innerJoin(guests, eq(guests.id, bookings.guestId))
      .leftJoin(rooms, eq(rooms.id, bookings.roomId))
      .innerJoin(roomTypes, eq(roomTypes.id, bookings.roomTypeId))
      .innerJoin(channels, eq(channels.id, bookings.channelId))
      .where(eq(bookings.id, id))

    if (!row) {
      throw new DomainError("not_found", "Booking not found", 404)
    }

    return {
      ...row.booking,
      guestName: row.guestName,
      roomNumber: row.roomNumber,
      roomTypeCode: row.roomTypeCode,
      channelCode: row.channelCode,
    }
  }

  private async property() {
    const [row] = await this.db.select().from(properties).limit(1)

    if (!row) {
      throw new DomainError("property_missing", "No property configured", 500)
    }

    return row
  }

  private async channel(code: string) {
    const [row] = await this.db
      .select()
      .from(channels)
      .where(eq(channels.code, code))

    return row ?? null
  }

  async eventsFor(bookingId: string) {
    return this.db
      .select()
      .from(bookingEvents)
      .where(eq(bookingEvents.bookingId, bookingId))
      .orderBy(bookingEvents.createdAt)
  }
}