// Written by hand for Decoyline, from common names and well-known towns. No data set was copied,
// so this file has the licence of the project. A longer list changes every fake name, so add
// words only together with a new masking key.

/** Language of names, streets and sentences, chosen for each source (FR-MSK-08). */
export const LANGUAGES = ['fr', 'en', 'ar'] as const;
export type Language = (typeof LANGUAGES)[number];

/** How a word is written, and its letters in an email address. */
export interface Name {
  text: string;
  latin: string;
}

export interface Lists {
  first: readonly Name[];
  last: readonly Name[];
  /** Plants and trees: for invented streets and companies. */
  nature: readonly string[];
  street: (number: number, word: string) => string;
  streetKinds: readonly string[];
  places: readonly (readonly [postcode: string, city: string])[];
  companyForms: readonly string[];
  sentences: readonly string[];
}

const split = (text: string) => text.trim().split(/\s*,\s*/);

const plainLetters = (text: string) =>
  text
    .normalize('NFD')
    .toLowerCase()
    .replace(/[^a-z]/g, '');

const latin = (text: string): Name[] =>
  split(text).map((word) => ({ text: word, latin: plainLetters(word) }));

/** `محمد mohamed, …` */
const arabic = (text: string): Name[] =>
  split(text).map((pair) => {
    const at = pair.lastIndexOf(' ');
    return { text: pair.slice(0, at), latin: pair.slice(at + 1) };
  });

const places = (text: string) =>
  split(text).map((place) => {
    const at = place.indexOf(' ');
    return [place.slice(0, at), place.slice(at + 1)] as const;
  });

const FRENCH: Lists = {
  first:
    latin(`Adèle, Adrien, Agathe, Alain, Alexandre, Alice, Aline, Amandine, Amélie, Anaïs, André,
    Anne, Antoine, Antonin, Apolline, Ariane, Armand, Arnaud, Arthur, Aurélie, Aurélien, Axelle,
    Baptiste, Bastien, Béatrice, Benjamin, Benoît, Bérénice, Bernard, Blanche, Brigitte, Bruno,
    Camille, Capucine, Caroline, Catherine, Cécile, Cédric, Céline, Charles, Charlotte, Chloé,
    Christelle, Christine, Christophe, Claire, Clara, Claude, Clémence, Clément, Colette, Coralie,
    Corentin, Cyril, Damien, Daniel, Daphné, David, Delphine, Denis, Diane, Didier, Dominique,
    Édouard, Élise, Élodie, Élisabeth, Éloïse, Émile, Émilie, Emma, Éric, Estelle, Étienne, Eugénie,
    Fabien, Fabrice, Fanny, Félix, Florence, Florian, François, Françoise, Frédéric, Gabriel,
    Gaëlle, Gaston, Geneviève, Georges, Gérard, Gilles, Grégoire, Guillaume, Guy, Hélène, Henri,
    Hubert, Hugo, Inès, Irène, Isabelle, Jacques, Jeanne, Jérôme, Joséphine, Jules, Julie, Julien,
    Juliette, Justine, Karine, Laura, Laurence, Laurent, Léa, Léon, Léonie, Lilian, Lise, Louis,
    Louise, Luc, Lucas, Lucie, Madeleine, Manon, Marc, Margaux, Marguerite, Marianne, Marine,
    Marion, Martin, Martine, Mathilde, Matthieu, Maxime, Mélanie, Michel, Mireille, Nadia,
    Nathalie, Nicolas, Noémie, Olivier, Pascal, Patrick, Paul, Pauline, Philippe, Pierre, Quentin,
    Raphaël, Rémi, Renée, Robin, Romain, Rose, Sabine, Samuel, Sandrine, Sarah, Sébastien, Simon,
    Solène, Sophie, Stéphane, Suzanne, Sylvain, Sylvie, Théo, Thérèse, Thibault, Thomas, Tristan,
    Valérie, Véronique, Victor, Vincent, Virginie, Xavier, Yann, Yves, Zoé`),
  last: latin(`Adam, Albert, Allard, Arnould, Aubert, Aubry, Bailly, Barbier, Baron, Barre, Baudry,
    Benard, Berger, Bernier, Berthelot, Bertin, Besson, Blanchard, Blondel, Bonnet, Boucher,
    Bouchet, Boulanger, Bourgeois, Boutin, Bouvier, Boyer, Breton, Briand, Brunel, Brunet, Camus,
    Carlier, Caron, Carpentier, Carre, Charpentier, Chauvin, Chevalier, Clerc, Colas, Colin,
    Collet, Cordier, Costa, Cousin, Daniel, David, Delage, Delmas, Deschamps, Devaux, Didier,
    Dubois, Dufour, Duhamel, Dumas, Dumont, Dupont, Dupuis, Durand, Duval, Evrard, Fabre, Faure,
    Fernandes, Ferrand, Fleury, Fontaine, Fournier, Gaillard, Garnier, Gauthier, Gerard, Germain,
    Gilbert, Girard, Giraud, Grondin, Guerin, Guichard, Guillet, Guillot, Guyot, Hamel, Hardy,
    Hebert, Henry, Herve, Huet, Humbert, Imbert, Jacob, Jacquet, Joly, Jourdan, Julien, Klein,
    Lacroix, Lambert, Lamy, Langlois, Laporte, Laurent, Lebrun, Leclerc, Lecomte, Lefevre, Leger,
    Legrand, Lejeune, Lemaire, Lemoine, Leroux, Leroy, Leveque, Lucas, Maillard, Mallet, Marchal,
    Marechal, Marie, Marion, Martel, Masson, Mathieu, Menard, Mercier, Meunier, Meyer, Michaud,
    Millet, Monnier, Moreau, Morel, Morin, Moulin, Navarro, Nicolas, Noel, Olivier, Paris, Pascal,
    Pelletier, Perret, Perrin, Petit, Philippe, Picard, Pichon, Poirier, Pons, Poulain, Prevost,
    Remy, Renard, Renaud, Renault, Rey, Reynaud, Richard, Riviere, Robin, Roche, Roger, Rolland,
    Rousseau, Roussel, Roux, Royer, Salmon, Schmitt, Simon, Tessier, Thibault, Thierry, Vallet,
    Vasseur, Verdier, Vidal, Vincent, Voisin, Weber`),
  nature:
    split(`Acacias, Aubépines, Aulnes, Bouleaux, Bruyères, Cèdres, Cerisiers, Charmes, Châtaigniers,
    Chênes, Coquelicots, Cyprès, Érables, Fougères, Frênes, Genêts, Glycines, Hêtres, Iris, Jonquilles,
    Lavandes, Lilas, Magnolias, Marronniers, Mélèzes, Mimosas, Mûriers, Noisetiers, Noyers, Oliviers,
    Ormes, Peupliers, Pins, Platanes, Pommiers, Roseaux, Sapins, Saules, Sorbiers, Tilleuls`),
  streetKinds: ['rue', 'avenue', 'allée', 'impasse', 'chemin'],
  street: (number, word) => `${number} ${word}`,
  places:
    places(`75011 Paris, 69003 Lyon, 13006 Marseille, 31000 Toulouse, 06000 Nice, 44000 Nantes,
    34000 Montpellier, 67000 Strasbourg, 33000 Bordeaux, 59000 Lille, 35000 Rennes, 51100 Reims,
    42000 Saint-Étienne, 76600 Le Havre, 83000 Toulon, 38000 Grenoble, 21000 Dijon, 49000 Angers,
    30000 Nîmes, 63000 Clermont-Ferrand, 37000 Tours, 87000 Limoges, 80000 Amiens, 57000 Metz,
    25000 Besançon, 66000 Perpignan, 45000 Orléans, 76000 Rouen, 14000 Caen, 54000 Nancy,
    84000 Avignon, 86000 Poitiers, 64000 Pau, 17000 La Rochelle, 72000 Le Mans, 29200 Brest,
    56100 Lorient, 10000 Troyes, 74000 Annecy, 02100 Saint-Quentin`),
  companyForms: ['SARL', 'SAS', 'SA', 'EURL'],
  sentences: split(`Le rendez-vous a été confirmé pour la semaine prochaine.,
    Merci de revoir ce point avant la fin du mois.,
    La demande a été transmise au service concerné.,
    Tout est en ordre de notre côté.,
    Une réponse sera envoyée dans les prochains jours.,
    Le document a été relu et validé.,
    Il reste une question à régler.,
    Le dossier est complet.,
    Aucune action supplémentaire pour le moment.,
    La livraison est prévue en début de semaine.,
    Le premier essai a bien fonctionné.,
    Une nouvelle version est disponible.,
    Le délai a été prolongé de quelques jours.,
    Ce texte remplace le contenu original.,
    La réunion a permis de clarifier plusieurs points.,
    Le matériel a été vérifié ce matin.,
    Nous attendons un retour avant de continuer.,
    La facture correspond au montant attendu.,
    Le problème ne s’est pas reproduit.,
    Tout sera prêt à temps.`),
};

const ENGLISH: Lists = {
  first:
    latin(`Aaron, Abigail, Adam, Adrian, Aidan, Alan, Albert, Alex, Alexis, Alfred, Alice, Alison,
    Amanda, Amber, Amy, Andrea, Andrew, Angela, Anna, Anthony, April, Arthur, Ashley, Audrey, Austin,
    Barbara, Beatrice, Ben, Beth, Blake, Brandon, Brenda, Brian, Bridget, Caleb, Cameron, Carl,
    Caroline, Carter, Catherine, Charles, Chloe, Claire, Clara, Cole, Connor, Craig, Daisy, Dale,
    Daniel, Darren, David, Dawn, Dean, Deborah, Dennis, Derek, Diana, Donald, Donna, Dorothy,
    Douglas, Dylan, Edith, Edward, Eleanor, Elijah, Elizabeth, Ella, Ellen, Emily, Emma, Eric, Ethan,
    Evelyn, Faith, Felix, Fiona, Frances, Frank, Gary, Gavin, George, Gerald, Grace, Graham, Grant,
    Hannah, Harold, Harriet, Harry, Hazel, Heather, Helen, Henry, Holly, Howard, Ian, Isaac,
    Isabel, Ivy, Jack, Jacob, James, Jane, Janet, Jason, Jean, Jennifer, Jeremy, Jessica, Joan,
    John, Jonathan, Joseph, Joyce, Judith, Julia, Karen, Kate, Keith, Kelly, Kenneth, Kevin, Kyle,
    Laura, Lauren, Lawrence, Leo, Lewis, Lily, Linda, Logan, Louis, Lucy, Luke, Margaret, Maria,
    Mark, Martha, Martin, Mary, Mason, Matthew, Megan, Melissa, Michael, Molly, Monica, Nancy,
    Naomi, Nathan, Neil, Nicholas, Nicole, Noah, Nora, Oliver, Olivia, Oscar, Owen, Pamela,
    Patricia, Patrick, Paul, Peter, Philip, Phoebe, Rachel, Ralph, Rebecca, Richard, Robert, Robin,
    Roger, Rosemary, Russell, Ruth, Ryan, Samuel, Sandra, Sarah, Scott, Sean, Sharon, Simon,
    Sophie, Stella, Stephen, Steven, Stuart, Susan, Teresa, Theodore, Thomas, Timothy, Tracy,
    Victoria, Vincent, Violet, Walter, Wendy, William, Zachary`),
  last: latin(`Abbott, Adams, Allen, Anderson, Andrews, Armstrong, Atkins, Bailey, Baker, Barker, Barnes,
    Barrett, Bates, Baxter, Bell, Bennett, Berry, Bishop, Black, Blake, Bolton, Booth, Bowen,
    Bradley, Brooks, Bryant, Burgess, Burke, Burns, Burton, Butler, Byrne, Campbell, Carlson,
    Carpenter, Carr, Carroll, Carter, Chambers, Chapman, Clarke, Coleman, Collins, Cooper, Cox,
    Crawford, Cunningham, Curtis, Dalton, Davidson, Dawson, Dean, Dixon, Douglas, Doyle, Duncan,
    Dunn, Edwards, Elliott, Ellis, Evans, Farrell, Ferguson, Fisher, Fleming, Fletcher, Ford,
    Foster, Fowler, Fox, Francis, Franklin, Fraser, Freeman, Fuller, Gardner, Gibson, Gilbert,
    Glover, Goodwin, Gordon, Graham, Grant, Graves, Griffin, Hale, Hamilton, Hancock, Hansen,
    Harding, Harper, Harris, Harvey, Hawkins, Hayes, Henderson, Higgins, Hill, Hoffman, Holmes,
    Hopkins, Houston, Howard, Hudson, Hughes, Hunter, Hutchinson, Ingram, Jackson, Jacobs,
    Jennings, Jensen, Johnston, Jordan, Keller, Kelly, Kennedy, Knight, Lambert, Lawson, Lloyd,
    Logan, Lowe, Lynch, Marshall, Mason, Matthews, Maxwell, McCarthy, McDonald, McKenzie, Meyer,
    Miles, Mills, Mitchell, Montgomery, Moore, Morgan, Morris, Morrison, Murphy, Murray, Nelson,
    Newman, Nichols, Norris, Norton, Osborne, Owens, Palmer, Parker, Parsons, Patterson, Payne,
    Perkins, Peters, Phillips, Pierce, Porter, Powell, Price, Quinn, Ramsey, Reed, Reynolds,
    Richards, Riley, Roberts, Robertson, Rogers, Ross, Russell, Ryan, Saunders, Schultz, Shaw,
    Shelton, Simmons, Simpson, Sinclair, Spencer, Stevens, Stewart, Stone, Sullivan, Sutton,
    Thornton, Turner, Walsh, Walton, Warren, Watkins, Watson, Weaver, Webb, Wells, Wheeler,
    Whitaker, Willis, Winters, Woods, Wright, Young`),
  nature:
    split(`Alder, Ash, Aspen, Bay, Beech, Birch, Bramble, Cedar, Cherry, Chestnut, Clover, Cypress,
    Daffodil, Elder, Elm, Fern, Fir, Hawthorn, Hazel, Heather, Holly, Hornbeam, Iris, Ivy, Juniper,
    Larch, Laurel, Lavender, Lilac, Linden, Magnolia, Maple, Mulberry, Oak, Olive, Pine, Poplar,
    Rowan, Spruce, Willow`),
  streetKinds: ['Street', 'Avenue', 'Lane', 'Road', 'Drive'],
  street: (number, word) => `${number} ${word}`,
  places: places(`10001 New York, 90012 Los Angeles, 60601 Chicago, 77002 Houston, 85004 Phoenix,
    19103 Philadelphia, 78205 San Antonio, 92101 San Diego, 75201 Dallas, 78701 Austin,
    32202 Jacksonville, 43215 Columbus, 46204 Indianapolis, 28202 Charlotte, 98101 Seattle,
    80202 Denver, 02108 Boston, 37201 Nashville, 48226 Detroit, 97204 Portland, 89101 Las Vegas,
    38103 Memphis, 40202 Louisville, 21202 Baltimore, 53202 Milwaukee, 87102 Albuquerque,
    85701 Tucson, 93721 Fresno, 95814 Sacramento, 64106 Kansas City, 30303 Atlanta, 68102 Omaha,
    27601 Raleigh, 33130 Miami, 55401 Minneapolis, 74103 Tulsa, 70112 New Orleans, 67202 Wichita,
    44114 Cleveland, 15222 Pittsburgh`),
  companyForms: ['Ltd', 'Inc', 'LLC', 'Group'],
  sentences: split(`The appointment was confirmed for next week.,
    Please look at this point before the end of the month.,
    The request was passed on to the right team.,
    Everything is in order on our side.,
    An answer will follow in the next few days.,
    The document was read and approved.,
    One question is still open.,
    The file is complete.,
    Nothing else to do for now.,
    The delivery is planned for early next week.,
    The first test went well.,
    A new version is available.,
    The deadline was moved by a few days.,
    This text stands in for the original.,
    The meeting made several points clearer.,
    The equipment was checked this morning.,
    We are waiting for an answer before going on.,
    The invoice matches the expected amount.,
    The problem did not come back.,
    It will all be ready in time.`),
};

const ARABIC: Lists = {
  first:
    arabic(`آدم adam, آمنة amina, إبراهيم ibrahim, أحمد ahmed, إدريس idris, أسماء asma, إسماعيل ismail,
    أشرف achraf, أمل amal, أمين amine, أميرة amira, أنس anas, إيمان iman, أيوب ayoub, بدر badr,
    بسمة basma, بشرى bouchra, بلال bilal, توفيق toufik, ثريا thouraya, جمال jamal, جميلة jamila,
    جواد jawad, حسن hassan, حسناء hasna, حسين hussein, حليمة halima, حمزة hamza, حنان hanane,
    حياة hayat, خالد khaled, خديجة khadija, داود daoud, دنيا dounia, رانيا rania, رشيد rachid,
    رضا reda, رقية rokaya, ريم rim, زكريا zakaria, زهرة zahra, زيد zayd, زينب zaynab, سارة sara,
    سامي sami, سعاد souad, سعيد said, سلمى salma, سليمان souleymane, سمير samir, سميرة samira,
    سناء sanaa, شيماء chaima, صالح saleh, صلاح salah, صوفيا sofia, طارق tarek, طه taha, عادل adel,
    عائشة aicha, عبد_الله abdallah, عبد_الرحمن abderrahmane, عثمان othmane, عزيزة aziza, علي ali,
    عمر omar, عمران imrane, فاطمة fatima, فؤاد fouad, فريد farid, فريدة farida, فيصل faisal,
    كريم karim, كريمة karima, كمال kamal, كوثر kaoutar, لطيفة latifa, ليلى layla, لينا lina,
    ماجد majed, مالك malek, محسن mohsen, محمد mohamed, محمود mahmoud, مراد mourad, مروان marwan,
    مريم maryam, مصطفى mustafa, منى mona, مهدي mehdi, موسى moussa, نادية nadia, ناصر nasser,
    نبيل nabil, نجاة najat, نجوى najwa, نسرين nisrine, نعيمة naima, نور nour, نورة noura, هاجر hajar,
    هالة hala, هدى houda, هشام hicham, هند hind, وليد walid, ياسر yasser, ياسمين yasmine, ياسين yassine,
    يحيى yahya, يوسف youssef, يونس younes`),
  last: arabic(`الإدريسي elidrissi, الأزهري elazhari, الأنصاري elansari, البكري elbakri, البغدادي elbaghdadi,
    البناني elbannani, التازي ettazi, التميمي ettamimi, التونسي ettounsi, الجابري eljabri,
    الجزائري eldjazairi, الحداد elhaddad, الحسني elhassani, الحكيم elhakim, الحلبي elhalabi,
    الخطيب elkhatib, الخياط elkhayat, الدباغ eddabbagh, الراشدي errachidi, الرفاعي errifai,
    الزهراوي ezzahraoui, الزيتوني ezzitouni, السالمي essalmi, السباعي essebai, السعدي essaadi,
    السقا essaqqa, الشامي echchami, الشرقاوي echcherqaoui, الشريف echcherif, الصالحي essalhi,
    الصباغ essabbagh, الصقلي essqalli, الطاهري ettahiri, الطرابلسي ettrabelsi, الطويل ettawil,
    العباسي elabbassi, العطار elattar, العلمي elalami, العلوي elalaoui, العمراني elamrani,
    الغزالي elghazali, الفارسي elfarsi, الفاسي elfassi, الفهري elfihri, القادري elkadiri,
    القاسمي elqasimi, القباج elkabbaj, القرشي elqorachi, الكتاني elkettani, المالكي elmalki,
    المراكشي elmarrakchi, المصري elmasri, المنصوري elmansouri, المهدي elmehdi, الناصري ennaciri,
    النجار ennajjar, النعيمي ennaimi, الهاشمي elhachimi, الهلالي elhilali, الوزاني elouazzani,
    اليعقوبي elyaacoubi, بركات barakat, بلقاسم belkacem, بنجلون benjelloun, بنسالم bensalem,
    بنعلي benali, بنموسى benmoussa, بوعزيز bouaziz, تازي tazi, جابر jaber, حجي hajji, حداد haddad,
    حمدان hamdan, حمودة hammouda, خليل khalil, درويش darwich, رمضان ramadan, زروق zerrouk,
    زيدان zidane, سرحان sarhan, سلامة salama, شعبان chaabane, صبري sabri, عاشور achour, عبود abboud,
    عزوزي azzouzi, عوض awad, غانم ghanem, فارس fares, قاسم kassem, كنعان kanaan, لحلو lahlou,
    محفوظ mahfoud, مرسي morsi, مسعود messaoud, منصور mansour, موسى moussa, نصر nasr, يعقوب yacoub`),
  nature:
    split(`الآس, الأرز, الأقحوان, البرتقال, البلوط, البنفسج, البيلسان, التفاح, التوت, التين, الجوز, الحبق,
    الخزامى, الخوخ, الدردار, الريحان, الرمان, الزان, الزعتر, الزعفران, الزنبق, الزيتون, السرو, السنديان,
    السوسن, الصفصاف, الصنوبر, العرعر, الغار, الكرز, الكستناء, الليمون, اللوز, المشمش, النارنج, النخيل,
    النرجس, النعناع, الورد, الياسمين`),
  streetKinds: ['شارع', 'زنقة', 'ممر', 'طريق'],
  street: (number, word) => `${word} ${number}`,
  places:
    places(`20000 الدار البيضاء, 10000 الرباط, 30000 فاس, 40000 مراكش, 90000 طنجة, 80000 أكادير,
    50000 مكناس, 60000 وجدة, 14000 القنيطرة, 93000 تطوان, 46000 آسفي, 24000 الجديدة`),
  companyForms: ['ش.م.م', 'ش.م', 'ومشاركوه'],
  sentences: split(`تم تأكيد الموعد للأسبوع القادم.,
    يرجى مراجعة هذه النقطة قبل نهاية الشهر.,
    تم تحويل الطلب إلى القسم المعني.,
    كل شيء على ما يرام من جهتنا.,
    سيصل الجواب خلال الأيام القادمة.,
    تمت قراءة الوثيقة والموافقة عليها.,
    بقي سؤال واحد دون جواب.,
    الملف كامل.,
    لا يوجد أي إجراء آخر في الوقت الحالي.,
    التسليم مقرر في بداية الأسبوع.,
    نجحت التجربة الأولى.,
    تتوفر نسخة جديدة.,
    تم تمديد الأجل بضعة أيام.,
    هذا النص بديل عن المحتوى الأصلي.,
    وضح الاجتماع عدة نقاط.,
    تم فحص المعدات هذا الصباح.,
    ننتظر ردا قبل المتابعة.,
    الفاتورة مطابقة للمبلغ المتوقع.,
    لم تتكرر المشكلة.,
    سيكون كل شيء جاهزا في الوقت المحدد.`),
};

/** `عبد_الله` is one name of two words. */
const spaced = (names: readonly Name[]): Name[] =>
  names.map(({ text, latin: letters }) => ({ text: text.replace('_', ' '), latin: letters }));

export const LISTS: Readonly<Record<Language, Lists>> = {
  fr: FRENCH,
  en: ENGLISH,
  ar: { ...ARABIC, first: spaced(ARABIC.first) },
};

/**
 * Numbers nobody can have. France: reserved for fiction by ARCEP, decision 25-2215. The last one is
 * for mobile numbers.
 */
export const FRENCH_FICTION = {
  fixed: ['019900', '026191', '035301', '046571', '053649'],
  mobile: '063998',
};

/** Area codes in use. Lines 555-0100 to 555-0199 are reserved for fiction in each (NANPA). */
export const AMERICAN_AREAS = split(
  '202, 212, 213, 303, 305, 312, 404, 415, 503, 512, 602, 617, 702, 713, 718, 773, 801, 816, 901, 917',
);

/** A country code the ITU lists as spare, so no network can route it (E.164, list of 2016). */
export const NOWHERE = '899';

/** Published by the card networks for tests; no bank accepts them. */
export const TEST_CARDS = split(
  `4111111111111111, 4242424242424242, 4012888888881881, 5555555555554444, 5105105105105100,
   378282246310005, 371449635398431, 6011111111111117, 6011000990139424, 3530111333300000,
   30569309025904, 38520000023237`,
);

/** The example account of each country, as printed in the IBAN registry. */
export const EXAMPLE_IBANS = split(
  `FR1420041010050500013M02606, DE89370400440532013000, GB29NWBK60161331926819,
   BE68539007547034, ES9121000418450200051332, IT60X0542811101000000123456, NL91ABNA0417164300,
   CH9300762011623852957, AT611904300234573201, PT50000201231234567890154,
   LU280019400644750000, IE29AIBK93115212345678, NO9386011117947, MA64011519000001205000534921`,
);
