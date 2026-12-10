import { Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { IconComponent } from '../../shared/icon.component';
import { DatatableComponent } from '../../components/datatable/datatable.component';
import { PageHeaderComponent } from '../../components/page-header/page-header.component';
import { ModalComponent } from '../../components/modal/modal.component';
import { ToastService } from '../../components/toast/toast.component';
import { StatCardComponent } from '../../components/stat-card/stat-card.component';
import {
  getTicketValidationRefusalMessage,
  PartnerApiService,
} from '../../services/partner-api.service';
import {
  ActionDef,
  BoardingStatus,
  ColumnDef,
  ManifestData,
  ManifestPassenger,
  ManifestStop,
} from '../../models';

type StatusFilter = 'ALL' | BoardingStatus;

/** Ligne affichée dans le tableau : le passager + le libellé français du statut. */
type ManifestRow = ManifestPassenger & { boardingStatusLabel: string };

const BOARDING_STATUS_LABELS: Record<BoardingStatus, string> = {
  PENDING: 'En attente',
  BOARDED: 'Embarqué',
  NO_SHOW: 'Non présenté',
  CANCELLED: 'Annulé',
};

const TRIP_STATUS: Record<string, { label: string; classes: string }> = {
  planifie: {
    label: 'PLANIFIÉ',
    classes: 'bg-primary/10 text-primary border-primary/20',
  },
  embarquement: {
    label: 'EMBARQUEMENT',
    classes: 'bg-warning-gold/10 text-tertiary-container border-warning-gold/30',
  },
  en_cours: {
    label: 'EN ROUTE',
    classes: 'bg-success-green/20 text-success-green border-success-green/30',
  },
  termine: {
    label: 'TERMINÉ',
    classes: 'bg-surface-container-high text-on-surface-variant border-border-subtle',
  },
  annule: {
    label: 'ANNULÉ',
    classes: 'bg-danger-red/10 text-danger-red border-danger-red/20',
  },
};

@Component({
  selector: 'app-trajet-manifeste',
  standalone: true,
  imports: [
    CommonModule,
    RouterLink,
    IconComponent,
    DatatableComponent,
    PageHeaderComponent,
    ModalComponent,
    StatCardComponent
  ],
  templateUrl: './trajet-manifeste.page.html',
  styleUrl: './trajet-manifeste.page.css',
})
export class TrajetManifestePage implements OnInit {
  private readonly api = inject(PartnerApiService);
  private readonly route = inject(ActivatedRoute);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  // ───────────── State ─────────────
  readonly tripInfo = signal<ManifestData | null>(null);
  readonly passengers = signal<ManifestPassenger[]>([]);
  readonly isLoading = signal<boolean>(true);
  readonly isModalOpen = signal<boolean>(false);
  readonly isScanOpen = signal<boolean>(false);
  readonly selectedPassenger = signal<ManifestPassenger | null>(null);
  readonly selectedManifestStatus = signal<StatusFilter>('ALL');

  // ───────────── Dérivés ─────────────
  readonly manifestStatusOptions = computed<Array<{ value: StatusFilter; label: string }>>(() => {
    const counts = this.stats();
    return [
      { value: 'ALL', label: `Tous (${counts.total})` },
      { value: 'PENDING', label: `${BOARDING_STATUS_LABELS.PENDING} (${counts.pending})` },
      { value: 'BOARDED', label: `${BOARDING_STATUS_LABELS.BOARDED} (${counts.boarded})` },
      { value: 'NO_SHOW', label: `${BOARDING_STATUS_LABELS.NO_SHOW} (${counts.noShow})` },
      { value: 'CANCELLED', label: `${BOARDING_STATUS_LABELS.CANCELLED} (${counts.cancelled})` },
    ];
  });

  readonly filteredPassengers = computed<ManifestRow[]>(() => {
    const filter = this.selectedManifestStatus();
    return this.passengers()
      .filter((p) => filter === 'ALL' || p.boardingStatus === filter)
      .map((p) => ({ ...p, boardingStatusLabel: this.getStatusText(p.boardingStatus) }));
  });

  readonly stats = computed(() => {
    const list = this.passengers();
    const count = (s: BoardingStatus) => list.filter((p) => p.boardingStatus === s).length;
    const cancelled = count('CANCELLED');
    const active = list.length - cancelled;
    const capacity = this.tripInfo()?.busInfo?.capacity || 0;
    return {
      total: list.length,
      active, // passagers avec un billet valide (hors annulés)
      boarded: count('BOARDED'),
      pending: count('PENDING'),
      noShow: count('NO_SHOW'),
      cancelled,
      occupancyRate: capacity ? Math.round((active / capacity) * 100) : 0,
      revenue: list
        .filter((p) => p.boardingStatus !== 'CANCELLED')
        .reduce((sum, p) => sum + (p.price || 0), 0),
    };
  });

  readonly tripStatus = computed(() => {
    const key = (this.tripInfo()?.status || '').toLowerCase();
    return TRIP_STATUS[key] ?? { label: key ? key.toUpperCase() : '—', classes: TRIP_STATUS['planifie'].classes };
  });

  readonly tripProgress = computed<ManifestStop[]>(() => {
    const trip = this.tripInfo();
    if (!trip) return [];
    if (trip.stops?.length) return trip.stops;

    const status = (trip.status || '').toLowerCase();
    const finished = status === 'termine';
    const underway = status === 'en_cours' || status === 'embarquement';

    const boarding: ManifestStop[] = (trip.boardingPoints ?? []).map((p, i) => ({
      location: p.name,
      time: p.time || this.formatTime(trip.departureTime),
      status: 'Embarquement',
      completed: finished || (status === 'en_cours'),
      current: status === 'embarquement' && i === 0,
    }));
    const deboarding: ManifestStop[] = (trip.deboardingPoints ?? []).map((p) => ({
      location: p.name,
      time: p.time || this.formatTime(trip.arrivalTime),
      status: 'Débarquement',
      completed: finished,
      current: false,
    }));
    return [...boarding, ...deboarding];
  });

  // ───────────── Tableau ─────────────
  readonly passengerColumns: ColumnDef[] = [
    { key: 'ticketNumber', label: 'Billet', sortable: true },
    { key: 'name', label: 'Passager', sortable: true },
    { key: 'phoneNumber', label: 'Téléphone' },
    { key: 'seatNumber', label: 'Siège', sortable: true },
    { key: 'boardingPoint', label: 'Embarquement', sortable: true },
    { key: 'deboardingPoint', label: 'Débarquement', sortable: true },
    { key: 'price', label: 'Prix', type: 'currency', sortable: true },
    { key: 'boardingStatusLabel', label: 'Statut', type: 'status', sortable: true },
  ];

  readonly passengerActions: ActionDef[] = [
    { label: 'Voir', icon: 'eye', action: (row: ManifestPassenger) => this.viewPassengerDetails(row) },
    {
      label: 'Valider',
      icon: 'check',
      action: (row: ManifestPassenger) => this.validatePassenger(row),
      condition: (row: ManifestPassenger) => row.boardingStatus === 'PENDING',
    },
  ];

  // ───────────── Cycle de vie ─────────────
  ngOnInit(): void {
    this.route.paramMap.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((params) => {
      const tripId = Number(params.get('id'));
      if (Number.isInteger(tripId) && tripId > 0) {
        this.loadManifestData(tripId);
      } else {
        this.isLoading.set(false);
      }
    });
  }

  loadManifestData(tripId: number): void {
    this.isLoading.set(true);
    this.api.getTripManifest(tripId).subscribe({
      next: (raw: any) => {
        const manifest = this.normalizeManifest(raw, tripId);
        this.tripInfo.set(manifest);
        this.passengers.set(manifest.passengers);
        this.isLoading.set(false);
      },
      error: (error) => {
        console.error('Error loading manifest:', error);
        this.toast.danger(error, 'Impossible de charger le manifeste du trajet');
        this.isLoading.set(false);
      },
    });
  }

  // ───────────── Actions UI ─────────────
  selectManifestStatus(value: string): void {
    this.selectedManifestStatus.set(value as StatusFilter);
  }

  printManifest(): void {
    window.print();
  }

  scanTicket(): void {
    this.isScanOpen.set(true);
  }

  closeScan(): void {
    this.isScanOpen.set(false);
  }

  /** Valide le billet saisi ou lu par une douchette (numéro de billet ou QR code). */
  submitScan(rawValue: string): void {
    const value = rawValue.trim().toLowerCase();
    if (!value) return;

    const passenger = this.passengers().find(
      (p) => p.ticketNumber.toLowerCase() === value || (p.qrCode || '').toLowerCase() === value,
    );
    if (!passenger) {
      this.toast.warning('Ce billet ne figure pas dans le manifeste de ce trajet.', 'Billet introuvable');
      return;
    }
    this.closeScan();
    this.validatePassenger(passenger);
  }

  viewPassengerDetails(passenger: ManifestPassenger): void {
    this.selectedPassenger.set(passenger);
    this.isModalOpen.set(true);
  }

  closeModal(): void {
    this.isModalOpen.set(false);
    this.selectedPassenger.set(null);
  }

  validatePassenger(passenger: ManifestPassenger): void {
    if (!passenger.ticketNumber) return;

    if (passenger.boardingStatus === 'CANCELLED') {
      this.toast.warning('Ce billet est annulé et ne peut pas être validé.', 'Billet annulé');
      return;
    }
    if (passenger.boardingStatus === 'BOARDED') {
      this.toast.warning(`${passenger.name} est déjà embarqué.`, 'Déjà validé');
      return;
    }

    const tripId = Number(this.tripInfo()?.tripId);
    if (!Number.isInteger(tripId) || tripId <= 0) {
      this.toast.warning(
        'Le trajet de ce manifeste est introuvable. Rechargez le manifeste avant de valider un billet.',
        'Trajet manquant',
      );
      return;
    }

    this.api.validateTicket(String(passenger.ticketNumber), tripId).subscribe({
      next: (response: any) => {
        if (response?.success) {
          this.passengers.update((list) =>
            list.map((p) =>
              p.ticketNumber === passenger.ticketNumber
                ? { ...p, boardingStatus: 'BOARDED' as const, boardingTime: new Date().toISOString() }
                : p,
            ),
          );
          this.toast.success(`Passager ${passenger.name} validé avec succès`, 'Embarquement validé');
        } else {
          this.toast.danger(getTicketValidationRefusalMessage(response), 'Validation échouée');
        }
      },
      error: (error) => {
        console.error('Error validating ticket:', error);
        this.toast.danger(getTicketValidationRefusalMessage(error), 'Erreur de validation du billet');
      },
    });
  }

  // ───────────── Formatage ─────────────
  getStatusText(status: string | undefined): string {
    if (!status) return 'Inconnu';
    return BOARDING_STATUS_LABELS[status as BoardingStatus] ?? status;
  }

  formatDateTime(value?: string | null): string {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime())
      ? value
      : date.toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' });
  }

  formatTime(value?: string | null): string {
    if (!value) return 'Horaires à venir';
    const date = new Date(value);
    return Number.isNaN(date.getTime())
      ? value
      : date.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  }

  // ───────────── Normalisation de l'API ─────────────
  /**
   * Accepte les formes de réponse connues :
   *  - un objet voyage (champs à plat : departureCity, bus.registrationNumber, driverName…)
   *    contenant éventuellement `passengers` ou `tickets` ;
   *  - un objet déjà au format ManifestData (route, busInfo, driver…) ;
   *  - directement un tableau de billets.
   */
  private normalizeManifest(raw: any, fallbackTripId: number): ManifestData {
    const isArray = Array.isArray(raw);
    const trip = isArray ? {} : (raw ?? {});
    const tickets: any[] = isArray ? raw : (trip.passengers ?? trip.tickets ?? []);

    const departure = trip.departureCity ?? trip.route?.departure ?? trip.departure ?? '';
    const arrival = trip.arrivalCity ?? trip.route?.arrival ?? trip.arrival ?? '';
    const departureTime =
      trip.departureTime ?? trip.route?.departureDateTime ?? tickets[0]?.departureTime ?? '';
    const arrivalTime =
      trip.estimatedArrivalTime ?? trip.arrivalTime ?? trip.route?.arrivalDateTime ?? tickets[0]?.arrivalTime;

    const bus = trip.bus ?? {};
    const busInfo = trip.busInfo ?? {
      id: Number(bus.id ?? trip.busId ?? 0),
      licensePlate:
        bus.registrationNumber ??
        bus.licensePlate ??
        trip.busRegistrationNumber ??
        tickets[0]?.busLicensePlate ??
        '',
      capacity: Number(bus.capacity ?? trip.maxSeats ?? trip.busCapacity ?? 0),
      model: bus.model ?? bus.category ?? trip.busType ?? trip.category ?? '',
      image: bus.photoUrl ?? bus.image,
    };

    const driver =
      trip.driver ??
      (trip.driverName
        ? {
            name: trip.driverName,
            license: trip.driverLicense,
            phone: trip.driverPhone,
            experience: trip.driverExperience,
            photo: trip.driverPhotoUrl,
          }
        : undefined);

    const hostess =
      trip.hostess ??
      (trip.hostessName
        ? { name: trip.hostessName, phone: trip.hostessPhone, photo: trip.hostessPhotoUrl }
        : undefined);

    return {
      ...trip,
      tripId: Number(trip.tripId ?? trip.id ?? fallbackTripId),
      route: {
        departure,
        arrival,
        departurePoint: trip.departurePoint?.name ?? trip.route?.departurePoint,
        arrivalPoint: trip.arrivalPoint?.name ?? trip.route?.arrivalPoint,
        departureDateTime: departureTime,
        arrivalDateTime: arrivalTime,
      },
      departure,
      arrival,
      departureCity: departure,
      arrivalCity: arrival,
      departureTime,
      arrivalTime,
      status: trip.status ?? trip.statut,
      busInfo,
      driver,
      hostess,
      passengers: tickets.map((t) => this.toPassenger(t)),
      boardingPoints: trip.boardingPoints ?? [],
      deboardingPoints: trip.deboardingPoints ?? [],
    } as ManifestData;
  }

  private toPassenger(t: any): ManifestPassenger {
    return {
      id: Number(t.id),
      reservationId: t.reservationId,
      name: t.passengerName ?? t.name ?? '—',
      seatNumber: t.seatNumber ?? '—',
      ticketNumber: String(t.ticketNumber ?? ''),
      boardingStatus: this.resolveBoardingStatus(t),
      phoneNumber: t.passengerPhone ?? t.phoneNumber ?? t.phone,
      boardingPoint: t.boardingPoint,
      deboardingPoint: t.deboardingPoint,
      price: t.ticketAmount ?? t.price,
      qrCode: t.qrCode ?? null,
      boardingTime: t.boardingTime ?? null,
      validatedByAgentName: t.validatedByAgentName ?? null,
    };
  }

  /** Déduit le statut d'embarquement d'un billet (champs `statusCode`, `isCancelled`, `boardingTime`). */
  private resolveBoardingStatus(t: any): BoardingStatus {
    const explicit = String(t.boardingStatus ?? '').toUpperCase();
    if (explicit in BOARDING_STATUS_LABELS) return explicit as BoardingStatus;

    const code = String(t.statusCode ?? '').toLowerCase();
    if (t.isCancelled || ['annule', 'annulee', 'cancelled', 'rembourse'].includes(code)) return 'CANCELLED';
    if (t.boardingTime || ['embarque', 'valide', 'utilise', 'boarded'].includes(code)) return 'BOARDED';
    if (['no_show', 'absent', 'non_presente'].includes(code)) return 'NO_SHOW';
    return 'PENDING';
  }
}