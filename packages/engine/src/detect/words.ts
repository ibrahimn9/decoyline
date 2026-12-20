import type { Kind } from './kinds.ts';

/**
 * Names people give to columns, in English, French, Spanish and German (LLD 2 §4). Written without
 * accents, in lower case, with a space between words: `date_naissance`, `dateNaissance` and
 * `DATE-NAISSANCE` all become `date naissance`.
 */
export const COLUMN_WORDS: readonly (readonly [Kind, string])[] = [
  [
    'email',
    `email, e mail, mail, courriel, adresse mail, adresse email, adresse electronique, correo,
     correo electronico, emailadresse, mailadresse`,
  ],
  [
    'phone',
    `phone, telephone, tel, mobile, cell, cellphone, fax, msisdn, whatsapp, portable, telefono,
     movil, celular, telefon, telefonnummer, handy, handynummer, mobilnummer, rufnummer,
     tlf, telno, telnr`,
  ],
  [
    'name',
    `first name, last name, full name, middle name, family name, given name, surname, maiden name,
     display name, nickname, firstname, lastname, fullname, contact name, customer name, user name,
     username, login, prenom, nom famille, nom complet, nom naissance, nom jeune fille, nom client,
     nom contact, pseudo, identifiant connexion, apellido, apellidos, primer apellido,
     segundo apellido, nombre completo, nombre cliente, nombre usuario, usuario, vorname, nachname,
     familienname, geburtsname, vollstandiger name, kundenname, benutzername, ansprechpartner,
     signatory, beneficiary, recipient, destinataire, beneficiaire, destinatario, empfanger,
     nom usage, identifiant, nombre pila, rufname, contact person, cardholder, titulaire, titular,
     karteninhaber, hausarzt, medecin, medico`,
  ],
  [
    'address',
    `address, street, address line, zip, zipcode, zip code, postal code, postcode, city, town,
     adresse, rue, voie, code postal, cp, ville, commune, lieu naissance, direccion, calle,
     codigo postal, ciudad, localidad, domicilio, strasse, hausnummer, plz, postleitzahl, stadt,
     ort, wohnort, anschrift, geburtsort, birthplace, birth place, addr, adr, lugar nacimiento`,
  ],
  [
    'company',
    `company, company name, employer, organisation, organization, societe, raison sociale,
     entreprise, employeur, empresa, razon social, firma, firmenname, arbeitgeber, unternehmen`,
  ],
  [
    'date_of_birth',
    `date of birth, birth date, birthdate, birthday, dob, born on, born, date naissance,
     date de naissance, naissance, ne le, fecha nacimiento, fecha de nacimiento, nacimiento,
     geburtsdatum, geburtstag, geb datum, year of birth, birth year, yob, annee naissance,
     ano nacimiento, geburtsjahr, date naiss, gebdat`,
  ],
  [
    'card',
    'card number, credit card, pan, cc number, numero carte, carte bancaire, numero tarjeta, tarjeta credito, tarjeta, kartennummer, kreditkarte',
  ],
  [
    'iban',
    'iban, bank account, account number, rib, compte bancaire, cuenta bancaria, numero cuenta, kontonummer, bankverbindung, konto',
  ],
  ['ip', 'ip, ip address, ipaddress, remote addr, client ip, adresse ip, direccion ip, ip adresse'],
  [
    'url',
    'url, website, web site, homepage, link, avatar, avatar url, photo url, site web, lien, sitio web, enlace, webseite',
  ],
  [
    'identifier',
    `ssn, social security, passport, passport number, national id, tax id, vat number,
     driving licence, driver license, license plate, device id, external id, customer number,
     securite sociale, numero secu, nir, passeport, piece identite, permis conduire, numero client,
     immatriculation, siret, dni, nie, nif, pasaporte, seguridad social, matricula, numero cliente,
     personalausweis, reisepass, steuernummer, steuer id, sozialversicherungsnummer, kundennummer,
     kennzeichen, ref, customer ref, reference number, tracking code, tracking number, code suivi,
     num client, num cliente, num ss, codigo seguimiento, sendungsnummer, versichertennummer,
     patient number`,
  ],
  [
    'secret',
    `password, passwd, pwd, password hash, secret, token, access token, refresh token, api key,
     apikey, private key, salt, otp, totp, pin, recovery code, mot de passe, mdp, jeton,
     cle api, cle secrete, contrasena, clave, clave secreta, passwort, kennwort, geheimnis,
     schlussel, session id, cookie`,
  ],
  [
    'free_text',
    `note, notes, comment, comments, description, message, body, bio, biography, about, feedback,
     remark, remarks, observations, transcript, commentaire, commentaires, remarque, remarques, texte,
     avis,
     motif, comentario, comentarios, nota, notas, observaciones, mensaje, descripcion, texto,
     bemerkung, bemerkungen, kommentar, notiz, notizen, nachricht, beschreibung, anmerkung,
     subject, objet, asunto, betreff`,
  ],
];

/** Mean a person's name in a table about people, and anything else elsewhere. */
export const BARE_NAMES = 'name, nom, nombre, names, noms';

export const PEOPLE_TABLES = `user, users, customer, customers, client, clients, person, persons,
  people, contact, contacts, employee, employees, member, members, patient, patients, student,
  students, account, accounts, profile, profiles, lead, leads, staff, subscriber, subscribers,
  guest, guests, passenger, passengers, applicant, applicants, author, authors, driver, drivers,
  utilisateur, utilisateurs, personne, personnes, salarie, salaries, employe, employes, adherent,
  adherents, membre, membres, eleve, eleves, usuario, usuarios, cliente, clientes, persona,
  personas, empleado, empleados, paciente, pacientes, contacto, contactos, alumno, alumnos,
  benutzer, kunde, kunden, personen, mitarbeiter, mitglied, mitglieder, patienten, kontakt,
  kontakte, schuler`;

/**
 * The column is about the thing and doesn't hold it: `email_verified`, `phone_count`,
 * `address_type`.
 */
export const ABOUT_WORDS = `verified, confirmed, enabled, disabled, count, total, type, status,
  state, sent, opened, at, on, flag, valid, validated, template, format, length, version, optin,
  consent, verifie, confirme, nombre de, statut, actif, envoye, verificado, confirmado, estado,
  tipo, enviado, activo, bestatigt, typ, anzahl, aktiv, gesendet, gultig, expires, expiry`;

/**
 * Few different values, and still not harmless: health, beliefs, origin, money. We never suggest
 * keeping these, whatever the values look like.
 */
export const SENSITIVE_WORDS = `gender, sex, religion, ethnicity, race, nationality, citizenship,
  marital status, diagnosis, disease, illness, allergy, allergies, medication, blood type,
  blood group, disability, pregnant, salary, wage, income, credit score, political, union member,
  orientation, criminal, weight, poids, peso, gewicht, medical history, antecedents,
  antecedentes, vorerkrankungen, sexe, genre, civilite, nationalite, situation familiale,
  diagnostic, maladie, allergie, traitement, groupe sanguin, handicap, salaire, revenu, syndicat,
  sexo, genero, nacionalidad, estado civil, diagnostico, enfermedad, alergia, alergias,
  medicacion, grupo sanguineo, discapacidad, salario, sueldo, ingresos, geschlecht,
  staatsangehorigkeit, familienstand, konfession, diagnose, krankheit, allergien, medikament,
  blutgruppe, behinderung, gehalt, einkommen, age, edad, alter`;

const STREET_WORDS = `street, st, road, rd, avenue, ave, lane, drive, boulevard, blvd, square,
  court, way, rue, chemin, allee, impasse, place, quai, route, cours, faubourg,
  close, crescent, gardens, terrace, quay, calle, avenida, plaza, paseo,
  carretera, camino, strasse, str, weg, platz, gasse, ring, ufer,
  damm, chaussee`;

export const list = (text: string): string[] =>
  text
    .split(',')
    .map((word) => word.trim().replace(/\s+/g, ' '))
    .filter((word) => word !== '');

export const STREETS: ReadonlySet<string> = new Set(list(STREET_WORDS));
